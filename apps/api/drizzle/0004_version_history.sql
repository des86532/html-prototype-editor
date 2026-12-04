ALTER TABLE "projects" ADD COLUMN "head_version_id" text;--> statement-breakpoint
ALTER TABLE "prototype_versions" ADD COLUMN "parent_version_id" text;--> statement-breakpoint
ALTER TABLE "prototype_versions" ADD COLUMN "kind" text DEFAULT 'published' NOT NULL;--> statement-breakpoint
ALTER TABLE "prototype_versions" ADD COLUMN "source" text DEFAULT 'upload' NOT NULL;--> statement-breakpoint
ALTER TABLE "prototype_versions" ADD COLUMN "message" text;--> statement-breakpoint
ALTER TABLE "prototype_versions" ADD COLUMN "created_by_id" text;--> statement-breakpoint
ALTER TABLE "prototype_versions" ADD COLUMN "manifest_hash" text;--> statement-breakpoint
-- 既有版本：manifest_hash 與 API 的計算方式相同（依路徑以位元組順序排序、`path:sha256` 以換行串接）
UPDATE "prototype_versions" AS v SET "manifest_hash" = m.h
FROM (
  SELECT "version_id",
    encode(sha256(convert_to(string_agg("path" || ':' || "sha256", E'\n' ORDER BY "path" COLLATE "C"), 'UTF8')), 'hex') AS h
  FROM "assets" GROUP BY "version_id"
) AS m
WHERE m."version_id" = v."id";--> statement-breakpoint
UPDATE "prototype_versions" SET "manifest_hash" = encode(sha256(''::bytea), 'hex') WHERE "manifest_hash" IS NULL;--> statement-breakpoint
ALTER TABLE "prototype_versions" ALTER COLUMN "manifest_hash" SET NOT NULL;--> statement-breakpoint
-- 既有版本依編號串成線性歷史
UPDATE "prototype_versions" AS v SET "parent_version_id" = p.prev
FROM (
  SELECT "id", lag("id") OVER (PARTITION BY "project_id" ORDER BY "number") AS prev FROM "prototype_versions"
) AS p
WHERE p."id" = v."id";--> statement-breakpoint
UPDATE "prototype_versions" AS v SET "created_by_id" = pr."owner_id"
FROM "projects" AS pr
WHERE pr."id" = v."project_id";--> statement-breakpoint
-- head：每個專案編號最大的 ready 版本
UPDATE "projects" AS pr SET "head_version_id" = (
  SELECT v."id" FROM "prototype_versions" AS v
  WHERE v."project_id" = pr."id" AND v."status" = 'ready'
  ORDER BY v."number" DESC LIMIT 1
);--> statement-breakpoint
ALTER TABLE "projects" ADD CONSTRAINT "projects_head_version_id_prototype_versions_id_fk" FOREIGN KEY ("head_version_id") REFERENCES "prototype_versions"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "prototype_versions" ADD CONSTRAINT "prototype_versions_parent_version_id_prototype_versions_id_fk" FOREIGN KEY ("parent_version_id") REFERENCES "prototype_versions"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "prototype_versions_parent_idx" ON "prototype_versions" USING btree ("parent_version_id");
