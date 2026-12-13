import { listen } from "../app/server.ts";
import { development } from "../dev.ts";
const server = listen(development(), "127.0.0.1", 0);
console.log(server.addr.port);
