-- AlterTable
ALTER TABLE "dispensations" ADD COLUMN "client_id" TEXT;

-- CreateIndex
CREATE UNIQUE INDEX "dispensations_client_id_produit_id_key" ON "dispensations"("client_id", "produit_id");
