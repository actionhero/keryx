import { api } from "./api";

await api.initialize();
// `bun run migrations add-media-table` writes drizzle/NNNN_add-media-table.sql
await api.db.generateMigrations({ name: process.argv[2] });
await api.stop();
