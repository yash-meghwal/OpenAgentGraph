export interface SecurityPolicy {
  allowNodeIntegration: boolean;
  contextIsolation: boolean;
  sandbox: boolean;
}

const policy: SecurityPolicy = {
  allowNodeIntegration: false,
  contextIsolation: true,
  sandbox: true,
};

/** Synthetic security policy module for Electron main/preload review. */
export function applySecurityPolicy(): SecurityPolicy {
  return { ...policy };
}

export function isHardened(): boolean {
  return policy.contextIsolation && policy.sandbox && !policy.allowNodeIntegration;
}
