-- Align device_templates.cancel_window_seconds default with 120s button/firmware window
ALTER TABLE "device_templates"
  ALTER COLUMN "cancel_window_seconds" SET DEFAULT 120;

UPDATE "device_templates"
  SET "cancel_window_seconds" = 120
  WHERE "cancel_window_seconds" IS NULL OR "cancel_window_seconds" = 60;
