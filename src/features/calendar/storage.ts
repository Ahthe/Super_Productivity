import { openDB } from "idb";
import { scope } from "../sync/scope";
export const storage = (id = scope) =>
  openDB("super-productivity-calendar-" + id, 1, {
    upgrade(db) {
      db.createObjectStore("blocks", { keyPath: "id" });
    },
  });
