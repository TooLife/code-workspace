export interface ServerOptions {
  parent: string;
  projectRoot: string;
  token?: string;
  auth?: boolean;
  watch?: boolean;
  settingsFile?: string;
  publicOrigin?: string;
  /**
   * Extra trusted host values (host or host:port) accepted regardless of where the process runs.
   * Containers see the Docker gateway as the client address, so the loopback rule in
   * access-policy.ts cannot admit a browser that reaches a published port.
   */
  trustedHosts?: string[];
  pickDirectory?: (initialPath: string) => Promise<string | null>;
}
