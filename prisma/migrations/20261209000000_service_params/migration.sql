-- AlterTable
ALTER TABLE "services" ADD COLUMN     "customBurst" TEXT,
ADD COLUMN     "customDownload" INTEGER,
ADD COLUMN     "customPriorityDown" INTEGER,
ADD COLUMN     "customPriorityUp" INTEGER,
ADD COLUMN     "customProfile" TEXT,
ADD COLUMN     "customUpload" INTEGER;

