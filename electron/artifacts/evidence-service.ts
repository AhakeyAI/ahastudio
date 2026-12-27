import type { ArtifactEvidencePacket } from './evidence-types.js';

type Listener = (instanceId: string, packet: ArtifactEvidencePacket | null, error?: string) => void;

// Native overlays can subscribe without access to a renderer bridge or the page.
export class ArtifactEvidenceService {
  private packets = new Map<string, ArtifactEvidencePacket>();
  private errors = new Map<string, string>();
  private listeners = new Set<Listener>();

  getActivePacket(instanceId: string) {
    const packet = this.packets.get(instanceId);
    return packet ? structuredClone(packet) : null;
  }

  onSelectionChange(listener: Listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  getError(instanceId: string) {
    return this.errors.get(instanceId);
  }

  publish(instanceId: string, packet: ArtifactEvidencePacket | null, error?: string) {
    if ((this.packets.get(instanceId) ?? null) === packet && this.errors.get(instanceId) === error) return;
    if (error) this.errors.set(instanceId, error);
    else this.errors.delete(instanceId);
    if (packet) this.packets.set(instanceId, packet);
    else this.packets.delete(instanceId);
    for (const listener of this.listeners) {
      try {
        listener(instanceId, this.getActivePacket(instanceId), error);
      } catch {
        /* A detached consumer must not prevent view cleanup. */
      }
    }
  }
}
