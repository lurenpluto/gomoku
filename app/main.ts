import { join } from "node:path";
import { Rooms } from "./game.ts";
import { connect, required } from "./platform.ts";
import { listen } from "./server.ts";

const directory = required("BUCKYOS_DATA_DIR");
const { platform, kernel } = await connect();
const rooms = new Rooms(join(directory, "gomoku.sqlite"), platform.instance);
listen(
  { platform, kernel, rooms },
  "0.0.0.0",
  Number(required("BUCKYOS_SERVICE_PORT")),
);
