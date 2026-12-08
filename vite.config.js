import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({ plugins: [react()], server: { port: 5173 } });

export default defineConfig({
  base: '/c3ihub-internship/',
  plugins: [react()],
  server: { port: 5173 },
});
