/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_DEMETER_ENDPOINT?: string;
  readonly VITE_DEMETER_API_KEY?: string;
  readonly VITE_BLOCKFROST_PROJECT_ID?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
