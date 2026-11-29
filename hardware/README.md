# Hardware

Parts, wiring and the printed housing for Presense.

## Parts

| Part | What it does |
|---|---|
| GOOUUU ESP32-S3-N16R8 board | The hub. Reads the LiDAR, receives the radar and door sensor by radio, sends everything to the laptop and the cloud |
| YDLidar X3 with its USB adapter | Spinning LiDAR. Finds the person's position |
| Radar module | Seeed MR60BHA2 on a XIAO ESP32-C6, in a small case. Reads breathing and heart rate |
| IR door sensor | An IR obstacle module on its own ESP32-S3 board. Reports each crossing of a doorway |
| One power bank with two USB ports | Powers the hub, the LiDAR and the radar |
| MG90S servo | Fitted in the printed housing (the housing is turned by hand) |
| Laptop | Runs the server and the web app. Joins the same phone hotspot as the hub |

## Wiring

One power bank, two cables from it. The hub passes 5 V out of its OTG socket, so the one cable on the hub also runs the LiDAR.

| # | From | To | Note |
|---|---|---|---|
| 1 | Power bank, port 1 | Hub socket **TTL** | Powers the hub and, through the hub, the LiDAR |
| 2 | Hub socket **OTG** | LiDAR adapter socket **Data** (USB-C) | The one data cable. Carries data and the LiDAR's power |
| 3 | Nothing | LiDAR adapter socket **Power** | Leave it empty |
| 4 | LiDAR adapter's 5-way socket | The LiDAR's own cable | Leave it as it came |
| 5 | Power bank, port 2 | Radar module USB-C | Power only. One cable on the radar at a time |

The hub's two USB-C sockets are marked **OTG** and **TTL**. TTL is the serial bridge, used to power the hub, to flash it and as a cable link to the laptop. OTG is the chip's own USB and goes to the LiDAR.

Door sensor (on its own ESP32-S3 board):

| IR module pin | Goes to |
|---|---|
| VCC | Board **3V3** (never 5 V) |
| GND | Board GND |
| OUT | Board **GPIO4** |

Mount the door sensor at the side of the doorway so a person passes close in front of it. These modules see only a short distance. A small screw on the module sets the range.

## Safety rules

- One 5 V source per board.
- 5 V never goes to a 3.3 V pin or to any GPIO.
- Nothing goes into the LiDAR adapter's Power socket while the hub has its own power.
- Do not tap the radar module's BOOT button. A short tap changes what it is.
- Keep bare boards on something that does not conduct: cardboard, a breadboard, a mouse mat.
- Power off while wiring.
- Run the radar module from the power bank, with one cable on it at a time.

## Demo table

- The device stands on the table with the radar facing the open side.
- A chair about 1 m from the device (1.5 m at most), straight in front. The radar reads breathing and heart rate up to about 1.5 m, and the person sits still for about 15 seconds before numbers appear.
- A clear path 2 to 3 m long for someone to walk, in view of the LiDAR.
- Nothing shiny or moving close behind the chair (fans, curtains, mirrors).

## Printed housing

The housing holds the radar module low and the LiDAR on top. The lower body turns by hand, with the MG90S servo fitted. The LiDAR stays fixed. The model files are in `hardware/model/`: the parts as `.stl`, the full model as `.step` and `.f3d`, and sliced files for a Bambu A1 mini.
