/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_ROSI_E2E: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
