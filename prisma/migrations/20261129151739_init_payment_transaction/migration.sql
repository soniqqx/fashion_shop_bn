/*
  Warnings:

  - You are about to drop the column `transaction_ref` on the `payment` table. All the data in the column will be lost.
  - A unique constraint covering the columns `[order_id,inventory_id,reason_id]` on the table `inventory_transaction` will be added. If there are existing duplicate values, this will fail.
  - A unique constraint covering the columns `[idempotency_key]` on the table `order` will be added. If there are existing duplicate values, this will fail.
  - A unique constraint covering the columns `[order_id]` on the table `payment` will be added. If there are existing duplicate values, this will fail.
  - Added the required column `updated_at` to the `payment` table without a default value. This is not possible if the table is not empty.

*/
-- CreateEnum
CREATE TYPE "PaymentTransactionType" AS ENUM ('CHARGE', 'REFUND');

-- CreateEnum
CREATE TYPE "PaymentTransactionStatus" AS ENUM ('PENDING', 'SUCCESS', 'FAILED', 'EXPIRED');

-- AlterEnum
-- This migration adds more than one value to an enum.
-- With PostgreSQL versions 11 and earlier, this is not possible
-- in a single migration. This can be worked around by creating
-- multiple migrations, each migration adding only one value to
-- the enum.


ALTER TYPE "PaymentStatus" ADD VALUE 'PARTIALLY_REFUNDED';
ALTER TYPE "PaymentStatus" ADD VALUE 'REFUNDED';

-- DropForeignKey
ALTER TABLE "payment" DROP CONSTRAINT "payment_order_id_fkey";

-- AlterTable
ALTER TABLE "cart" ADD COLUMN     "version" INTEGER NOT NULL DEFAULT 1;

-- AlterTable
ALTER TABLE "inventory_transaction" ADD COLUMN     "order_id" TEXT;

-- AlterTable
ALTER TABLE "order" ADD COLUMN     "idempotency_key" TEXT;

-- AlterTable
ALTER TABLE "payment" DROP COLUMN "transaction_ref",
ADD COLUMN     "paid_amount" DECIMAL(10,2) NOT NULL DEFAULT 0,
ADD COLUMN     "refunded_amount" DECIMAL(10,2) NOT NULL DEFAULT 0,
ADD COLUMN     "updated_at" TIMESTAMP(3) NOT NULL,
ALTER COLUMN "status" SET DEFAULT 'PENDING',
ALTER COLUMN "method" DROP NOT NULL;

-- CreateTable
CREATE TABLE "payment_transaction" (
    "id" TEXT NOT NULL,
    "payment_id" TEXT NOT NULL,
    "type" "PaymentTransactionType" NOT NULL DEFAULT 'CHARGE',
    "status" "PaymentTransactionStatus" NOT NULL DEFAULT 'PENDING',
    "method" TEXT NOT NULL,
    "provider" TEXT,
    "amount" DECIMAL(10,2) NOT NULL,
    "transaction_ref" TEXT,
    "idempotency_key" TEXT,
    "failure_code" TEXT,
    "failure_reason" TEXT,
    "raw_response" JSONB,
    "expires_at" TIMESTAMP(3),
    "processed_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "payment_transaction_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "payment_transaction_transaction_ref_key" ON "payment_transaction"("transaction_ref");

-- CreateIndex
CREATE UNIQUE INDEX "payment_transaction_idempotency_key_key" ON "payment_transaction"("idempotency_key");

-- CreateIndex
CREATE INDEX "payment_transaction_payment_id_idx" ON "payment_transaction"("payment_id");

-- CreateIndex
CREATE INDEX "payment_transaction_payment_id_status_idx" ON "payment_transaction"("payment_id", "status");

-- CreateIndex
CREATE UNIQUE INDEX "inventory_transaction_order_id_inventory_id_reason_id_key" ON "inventory_transaction"("order_id", "inventory_id", "reason_id");

-- CreateIndex
CREATE UNIQUE INDEX "order_idempotency_key_key" ON "order"("idempotency_key");

-- CreateIndex
CREATE UNIQUE INDEX "payment_order_id_key" ON "payment"("order_id");

-- AddForeignKey
ALTER TABLE "payment" ADD CONSTRAINT "payment_order_id_fkey" FOREIGN KEY ("order_id") REFERENCES "order"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "payment_transaction" ADD CONSTRAINT "payment_transaction_payment_id_fkey" FOREIGN KEY ("payment_id") REFERENCES "payment"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "inventory_transaction" ADD CONSTRAINT "inventory_transaction_order_id_fkey" FOREIGN KEY ("order_id") REFERENCES "order"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
