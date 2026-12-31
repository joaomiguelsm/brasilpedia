ALTER TABLE users ADD COLUMN public_id TEXT;
--> statement-breakpoint
CREATE UNIQUE INDEX users_public_id_idx ON users (public_id);
