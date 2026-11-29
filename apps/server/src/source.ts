import type { ClientMessage, HubLine, ServerMessage } from '@wth/contract';

export type SourceId = 'serial' | 'replay' | 'mock';

/**
 * What a source yields. Hub sources (serial, replay) yield hub-level events; the mock yields finished
 * world state (`world`) because there is no hardware to derive it from.
 */
export type SourceEvent =
  | { kind: 'hub-line'; line: HubLine }
  | { kind: 'hub-online' }
  | { kind: 'hub-offline' }
  | { kind: 'world'; message: ServerMessage };

export type SourceListener = (event: SourceEvent) => void;

export interface Source {
  readonly id: SourceId;
  start(listener: SourceListener): void | Promise<void>;
  stop(): void | Promise<void>;
  /**
   * Optional. The mock handles `ack` and `relearn` itself (it has no Tracker or AlertEngine).
   * Hub sources leave this out; the server then hands client messages to the HubBridge.
   */
  handleClient?(msg: ClientMessage): void;
}
