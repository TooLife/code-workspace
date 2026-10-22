export interface ServerOptions {
  parent: string;
  projectRoot: string;
  token?: string;
  auth?: boolean;
  watch?: boolean;
  settingsFile?: string;
  publicOrigin?: string;
  pickDirectory?: (initialPath: string) => Promise<string | null>;
}
