// See usb_lidar.h. ESP-IDF USB Host Library (usb/usb_host.h), as shipped in the pinned
// arduino-esp32 core. CP210x requests come from core/cp210x (host-tested).
#include "hub_config.h"

#if HUB_LIDAR_USB

#include "usb_lidar.h"

#include <freertos/FreeRTOS.h>
#include <freertos/stream_buffer.h>
#include <freertos/task.h>
#include <string.h>
#include <usb/usb_host.h>

#include <atomic>

#include "core/cp210x.h"

namespace hub {
namespace {

constexpr size_t kStreamBytes = 8192;     // ~0.7 s of X3 data at 115200 baud
constexpr size_t kBulkBytes = 512;        // multiple of the CP210x's 64-byte packets
constexpr int kBulkInFlight = 2;          // double-buffered so the bridge never stalls
constexpr uint32_t kControlTimeoutMs = 1000;

StreamBufferHandle_t gStream = nullptr;
usb_host_client_handle_t gClient = nullptr;
usb_device_handle_t gDevice = nullptr;
cp210x::BulkEndpoints gEp;
usb_transfer_t* gControl = nullptr;
usb_transfer_t* gBulk[kBulkInFlight] = {};
std::atomic<int> gBulkPending{0};
bool gDtrOn = true;

std::atomic<uint8_t> gNewAddress{0};      // set by the client callback, consumed by the task
std::atomic<bool> gGone{false};
std::atomic<uint32_t> gWantBaud{115200};
std::atomic<bool> gFlush{false};
volatile bool gControlDone = false;
volatile usb_transfer_status_t gControlStatus = USB_TRANSFER_STATUS_ERROR;

portMUX_TYPE gStatsMux = portMUX_INITIALIZER_UNLOCKED;
UsbLidarStats gStats;

void statsUpdate(void (*fn)(UsbLidarStats&)) {
  portENTER_CRITICAL(&gStatsMux);
  fn(gStats);
  portEXIT_CRITICAL(&gStatsMux);
}

void hostDaemonTask(void*) {
  for (;;) {
    uint32_t flags = 0;
    usb_host_lib_handle_events(portMAX_DELAY, &flags);
    if (flags & USB_HOST_LIB_EVENT_FLAGS_NO_CLIENTS) usb_host_device_free_all();
  }
}

void clientEvent(const usb_host_client_event_msg_t* msg, void*) {
  if (msg->event == USB_HOST_CLIENT_EVENT_NEW_DEV) gNewAddress = msg->new_dev.address;
  else if (msg->event == USB_HOST_CLIENT_EVENT_DEV_GONE) gGone = true;
}

void controlDone(usb_transfer_t* t) {
  gControlStatus = t->status;
  gControlDone = true;
}

// Runs inside usb_host_client_handle_events() in the client task.
void bulkDone(usb_transfer_t* t) {
  if (t->status == USB_TRANSFER_STATUS_COMPLETED) {
    const size_t got = static_cast<size_t>(t->actual_num_bytes);
    if (got) {
      const size_t sent = xStreamBufferSend(gStream, t->data_buffer, got, 0);
      portENTER_CRITICAL(&gStatsMux);
      gStats.bytesIn += got;
      gStats.overflowBytes += got - sent;
      portEXIT_CRITICAL(&gStatsMux);
    }
    if (!gGone && usb_host_transfer_submit(t) == ESP_OK) return;
  } else if (t->status != USB_TRANSFER_STATUS_NO_DEVICE && t->status != USB_TRANSFER_STATUS_CANCELED) {
    statsUpdate([](UsbLidarStats& s) { ++s.transferErrors; });
    if (!gGone && usb_host_transfer_submit(t) == ESP_OK) return;  // retry; unplug ends the loop
  }
  --gBulkPending;
}

// Sends one CP210x request and waits for it, pumping client events meanwhile (the
// completion callback only runs from inside usb_host_client_handle_events).
bool control(const cp210x::Request& r) {
  const size_t n = cp210x::serialize(r, gControl->data_buffer, gControl->data_buffer_size);
  if (!n) return false;
  gControl->num_bytes = static_cast<int>(n);
  gControl->device_handle = gDevice;
  gControl->bEndpointAddress = 0;
  gControl->callback = controlDone;
  gControl->context = nullptr;
  gControlDone = false;
  if (usb_host_transfer_submit_control(gClient, gControl) != ESP_OK) return false;
  const TickType_t start = xTaskGetTickCount();
  while (!gControlDone) {
    usb_host_client_handle_events(gClient, pdMS_TO_TICKS(10));
    if (xTaskGetTickCount() - start > pdMS_TO_TICKS(kControlTimeoutMs)) return false;
  }
  return gControlStatus == USB_TRANSFER_STATUS_COMPLETED;
}

bool applyBaud(uint32_t baud) {
  if (!control(cp210x::setBaudrate(gEp.iface, baud))) return false;
  xStreamBufferReset(gStream);  // anything queued was read at the old baud
  portENTER_CRITICAL(&gStatsMux);
  gStats.appliedBaud = baud;
  portEXIT_CRITICAL(&gStatsMux);
  return true;
}

void closeDevice() {
  // Bulk transfers end on their own with NO_DEVICE after an unplug; wait for them so their
  // buffers are not freed while the host stack still owns them.
  const TickType_t start = xTaskGetTickCount();
  while (gBulkPending > 0 && xTaskGetTickCount() - start < pdMS_TO_TICKS(500)) {
    usb_host_client_handle_events(gClient, pdMS_TO_TICKS(10));
  }
  if (gBulkPending > 0 && gDevice) {
    usb_host_endpoint_halt(gDevice, gEp.inAddress);
    usb_host_endpoint_flush(gDevice, gEp.inAddress);
    const TickType_t flushStart = xTaskGetTickCount();
    while (gBulkPending > 0 && xTaskGetTickCount() - flushStart < pdMS_TO_TICKS(500))
      usb_host_client_handle_events(gClient, pdMS_TO_TICKS(10));
  }
  if (gDevice) {
    usb_host_interface_release(gClient, gDevice, gEp.iface);
    usb_host_device_close(gClient, gDevice);
    gDevice = nullptr;
  }
  statsUpdate([](UsbLidarStats& s) {
    s.connected = false;
    s.appliedBaud = 0;
  });
}

bool openDevice(uint8_t address) {
  if (usb_host_device_open(gClient, address, &gDevice) != ESP_OK) {
    gDevice = nullptr;
    return false;
  }
  const usb_device_desc_t* desc = nullptr;
  usb_host_get_device_descriptor(gDevice, &desc);
  const uint16_t vid = desc ? desc->idVendor : 0, pid = desc ? desc->idProduct : 0;
  portENTER_CRITICAL(&gStatsMux);
  ++gStats.attaches;
  gStats.lastVid = vid;
  gStats.lastPid = pid;
  portEXIT_CRITICAL(&gStatsMux);
  if (!cp210x::isSupported(vid, pid)) {
    statsUpdate([](UsbLidarStats& s) { ++s.unsupported; });
    usb_host_device_close(gClient, gDevice);
    gDevice = nullptr;
    return false;
  }
  const usb_config_desc_t* config = nullptr;
  if (usb_host_get_active_config_descriptor(gDevice, &config) != ESP_OK || !config) goto fail_open;
  gEp = cp210x::findBulkEndpoints(reinterpret_cast<const uint8_t*>(config), config->wTotalLength);
  if (!gEp.found) goto fail_open;
  if (usb_host_interface_claim(gClient, gDevice, gEp.iface, 0) != ESP_OK) goto fail_open;
  if (!control(cp210x::ifcEnable(gEp.iface, true)) || !control(cp210x::setLineCtl8N1(gEp.iface)) ||
      !control(cp210x::setMhs(gEp.iface, gDtrOn, true)) || !applyBaud(gWantBaud.load())) {
    usb_host_interface_release(gClient, gDevice, gEp.iface);
    goto fail_open;
  }
  gGone = false;
  for (int i = 0; i < kBulkInFlight; ++i) {
    usb_transfer_t* t = gBulk[i];
    t->device_handle = gDevice;
    t->bEndpointAddress = gEp.inAddress;
    t->num_bytes = static_cast<int>(kBulkBytes);
    t->callback = bulkDone;
    t->context = nullptr;
    if (usb_host_transfer_submit(t) == ESP_OK) ++gBulkPending;
  }
  if (gBulkPending == 0) {
    closeDevice();
    statsUpdate([](UsbLidarStats& s) { ++s.setupFailures; });
    return false;
  }
  statsUpdate([](UsbLidarStats& s) { s.connected = true; });
  return true;

fail_open:
  statsUpdate([](UsbLidarStats& s) { ++s.setupFailures; });
  usb_host_device_close(gClient, gDevice);
  gDevice = nullptr;
  return false;
}

void clientTask(void*) {
  for (;;) {
    usb_host_client_handle_events(gClient, pdMS_TO_TICKS(20));
    if (gGone.exchange(false) && gDevice) closeDevice();
    const uint8_t address = gNewAddress.exchange(0);
    if (address && !gDevice) openDevice(address);
    if (gDevice) {
      const uint32_t want = gWantBaud.load();
      UsbLidarStats s = usbLidarStats();
      if (s.connected && s.appliedBaud != want) applyBaud(want);
    }
    if (gFlush.exchange(false)) xStreamBufferReset(gStream);
  }
}

}  // namespace

bool usbLidarBegin(uint32_t initialBaud, bool dtrOn) {
  gWantBaud = initialBaud;
  gDtrOn = dtrOn;
  gStream = xStreamBufferCreate(kStreamBytes, 1);
  if (!gStream) return false;
  usb_host_config_t hostConfig = {};
  hostConfig.skip_phy_setup = false;  // the host stack moves the internal PHY from USB-Serial/JTAG to OTG
  hostConfig.intr_flags = ESP_INTR_FLAG_LEVEL1;
  if (usb_host_install(&hostConfig) != ESP_OK) return false;
  usb_host_client_config_t clientConfig = {};
  clientConfig.is_synchronous = false;
  clientConfig.max_num_event_msg = 5;
  clientConfig.async.client_event_callback = clientEvent;
  clientConfig.async.callback_arg = nullptr;
  if (usb_host_client_register(&clientConfig, &gClient) != ESP_OK) return false;
  if (usb_host_transfer_alloc(64, 0, &gControl) != ESP_OK) return false;
  for (int i = 0; i < kBulkInFlight; ++i)
    if (usb_host_transfer_alloc(kBulkBytes, 0, &gBulk[i]) != ESP_OK) return false;
  statsUpdate([](UsbLidarStats& s) { s.installed = true; });
  // Core 0 with the radio; loop() runs on core 1 and only reads the stream buffer.
  if (xTaskCreatePinnedToCore(hostDaemonTask, "usb_host", 4096, nullptr, 5, nullptr, 0) != pdPASS) return false;
  if (xTaskCreatePinnedToCore(clientTask, "usb_lidar", 4096, nullptr, 4, nullptr, 0) != pdPASS) return false;
  return true;
}

void usbLidarSetBaud(uint32_t baud) { gWantBaud = baud; }

void usbLidarFlush() { gFlush = true; }

size_t usbLidarAvailable() { return gStream ? xStreamBufferBytesAvailable(gStream) : 0; }

size_t usbLidarRead(uint8_t* out, size_t max) {
  return gStream ? xStreamBufferReceive(gStream, out, max, 0) : 0;
}

UsbLidarStats usbLidarStats() {
  portENTER_CRITICAL(&gStatsMux);
  const UsbLidarStats copy = gStats;
  portEXIT_CRITICAL(&gStatsMux);
  return copy;
}

}  // namespace hub

#endif  // HUB_LIDAR_USB
