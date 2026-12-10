import { buildApp } from "./app.js";

const port = Number(process.env.PORT ?? 8000);
const app = await buildApp();
app
  .listen({ port, host: "0.0.0.0" })
  .then(() => console.info(`API listening on :${port} (web UI at http://localhost:${port}/)`))
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
