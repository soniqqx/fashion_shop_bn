/*
  Warnings:

  - You are about to drop the `payment_transaction` table. If the table is not empty, all the data it contains will be lost.
  - A unique constraint covering the columns `[idempotency_key]` on the table `payment` will be added. If there are existing duplicate values, this will fail.
  - A unique constraint covering the columns `[order_id,idempotency_key]` on the table `payment` will be added. If there are existing duplicate values, this will fail.

*/
-- DropForeignKey
ALTER TABLE "payment_transaction" DROP CONSTRAINT "payment_transaction_payment_id_fkey";

-- DropIndex
DROP INDEX "payment_order_id_key";

-- AlterTable
ALTER TABLE "payment" ADD COLUMN     "idempotency_key" TEXT;

-- DropTable
DROP TABLE "payment_transaction";

-- DropEnum
DROP TYPE "PaymentTransactionStatus";

-- DropEnum
DROP TYPE "PaymentTransactionType";

-- CreateIndex
CREATE UNIQUE INDEX "payment_idempotency_key_key" ON "payment"("idempotency_key");

-- CreateIndex
CREATE UNIQUE INDEX "payment_order_id_idempotency_key_key" ON "payment"("order_id", "idempotency_key");
