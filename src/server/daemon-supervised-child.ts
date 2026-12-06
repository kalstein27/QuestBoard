/** A private parent/child IPC contract, not a network authorization grant. */
export class SupervisorRequestGate {
  #open = false;
  #active = 0;
  begin(): (() => void) | undefined {
    if (!this.#open) return undefined;
    this.#active++;
    let released = false;
    return () => { if (!released) { released = true; this.#active--; } };
  }
  activate(): void { this.#open = true; }
  close(): void { this.#open = false; }
  drain(hasBackgroundWork: () => boolean): boolean {
    const wasOpen = this.#open;
    this.#open = false;
    if (this.#active || hasBackgroundWork()) {
      this.#open = wasOpen;
      return false;
    }
    return true;
  }
}

export function attachSupervisorChild(
  gate: SupervisorRequestGate,
  identity: { databaseId: string; workspacePath: string; databasePath: string },
  url: string,
  hasBackgroundWork: () => boolean,
  shutdown: () => Promise<void>,
): void {
  if (!process.send || !process.connected) throw new Error("supervisor IPC required");
  let stopping = false;
  const send = (message: object) => { if (process.connected) process.send?.(message); };
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    gate.close();
    try {
      await shutdown();
      send({ type: "stopped" });
      if (process.connected) process.disconnect?.();
    } catch {
      process.exitCode = 1;
      if (process.connected) process.disconnect?.();
    }
  };
  process.on("message", (message: unknown) => {
    if (stopping || !message || typeof message !== "object") return;
    const type = (message as { type?: unknown }).type;
    if (type === "activate") {
      gate.activate();
      send({ type: "active" });
    } else if (type === "drain") {
      if (!gate.drain(hasBackgroundWork)) send({ type: "busy" });
      else void stop();
    }
  });
  // No orphaned accepting daemon after loss of its lifecycle owner. Do not
  // interrupt active application requests or refresh jobs on disconnect.
  process.once("disconnect", () => {
    gate.close();
    const finish = () => {
      if (gate.drain(hasBackgroundWork)) void stop();
      else setTimeout(finish, 250);
    };
    finish();
  });
  send({ type: "ready", identity, url, commit: process.env.QUESTBOARD_SUPERVISED_COMMIT });
}
