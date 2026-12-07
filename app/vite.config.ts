import { cloudflare } from "@cloudflare/vite-plugin";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

const DEV_PORT = 5273;

export default defineConfig({
  plugins: [react(), tailwindcss(), cloudflare()],
  server: { port: DEV_PORT, strictPort: true },
});
