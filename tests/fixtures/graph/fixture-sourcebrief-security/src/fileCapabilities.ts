export type FileCapability = "read" | "write" | "execute";

const allowed: Record<FileCapability, string[]> = {
  read: ["user-config.json", "playlist.json"],
  write: ["user-config.json"],
  execute: [],
};

/** Synthetic file-capability gate for security review fixtures. */
export function assertFileCapability(capability: FileCapability, target: string): void {
  const list = allowed[capability] ?? [];
  if (!list.includes(target)) {
    throw new Error(`Capability ${capability} denied for ${target}`);
  }
}

export function listCapabilities(): FileCapability[] {
  return ["read", "write", "execute"];
}
