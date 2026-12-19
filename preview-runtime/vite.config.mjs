import path from "node:path";
import { fileURLToPath } from "node:url";
import tailwind from "@tailwindcss/vite";
const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.dirname(here);
const local = name => path.join(here, name);
const aliases = {
  "@hatch/space-sdk": local("sdk-server.ts"),
  "@hatch/space-sdk/client": local("sdk-client.tsx"),
  "@hatch/space-sdk/fields": local("sdk-fields.ts"),
};
export default {
  root: path.join(root, "client"),
  plugins: [
    {
      name: "local-studio-preview",
      enforce: "pre",
      transformIndexHtml() {
        return [{ tag: "meta", attrs: { name: "studio-preview", content: "true" }, injectTo: "head" }];
      },
      resolveId(source, importer) {
        if (aliases[source]) return aliases[source];
        if (source === "./providers" && importer?.replaceAll("\\", "/").endsWith("/server/src/actions.ts")) return local("mock-provider.ts");
      },
      transform(code, id) {
        if (id.replaceAll("\\", "/").endsWith("/client/src/App.tsx")) {
          return code.replace(/\s+with\s*\{\s*type:\s*["']macro["']\s*\}/g, "");
        }
      },
      configureServer(server) {
        const clients = new Set();
        globalThis.__studioPreviewNotify = () => {
          for (const res of clients) res.write("data: refresh\n\n");
        };
        server.middlewares.use(async (req, res, next) => {
          if (req.url === "/local/events") {
            res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" });
            res.write(": connected\n\n"); clients.add(res);
            req.on("close", () => clients.delete(res)); return;
          }
          if (req.url !== "/local/actions" || req.method !== "POST") return next();
          try {
            const host = req.headers.host || "";
            const origin = req.headers.origin;
            if (!/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(host) ||
                (origin && origin !== `http://${host}`) ||
                !/^application\/json(?:;|$)/i.test(req.headers["content-type"] || "")) {
              res.writeHead(403); res.end(); return;
            }
            let body = "";
            for await (const chunk of req) {
              body += chunk;
              if (body.length > 1000000) throw new Error("請求過大");
            }
            const { action, args } = JSON.parse(body);
            const backend = await server.ssrLoadModule("/@fs/" + local("backend.ts").replaceAll("\\", "/"));
            const result = await backend.execute(action, args);
            res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
            res.end(JSON.stringify({ result }));
          } catch (error) {
            res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
            res.end(JSON.stringify({ error: error instanceof Error ? error.message : "本機服務錯誤" }));
          }
        });
      },
    },
    tailwind(),
  ],
  esbuild: { jsx: "automatic" },
  server: { host: "127.0.0.1", port: Number(process.env.STUDIO_PREVIEW_PORT || 4178), strictPort: true, fs: { allow: [root] } },
};

