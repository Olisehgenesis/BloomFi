/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_BLOCKFROST_PROJECT_ID?: string;
  readonly VITE_PROVIDER_URL?: string;
  readonly VITE_SETTINGS_POLICY_ID?: string;
  readonly VITE_SETTINGS_TOKEN_NAME?: string;
  readonly VITE_SETTINGS_ADDRESS?: string;
  readonly VITE_NETWORK?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
