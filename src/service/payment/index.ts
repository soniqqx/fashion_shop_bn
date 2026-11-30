import { Decimal } from "@prisma/client/runtime/client"
import { OrderStatus, PaymentStatus, Prisma, TransactionType } from "../../generated/prisma/client"
import { prisma } from "../../lib/prisma"
import { AppError } from "../../lib/errors"
import { inventoryService } from "../inventory"
import { inventoryTransactionService } from "../inventoryTransaction"
import { inventoryReasonService } from "../inventoryReason"

const ALLOWED_STATUS_TRANSITIONS: Partial<Record<PaymentStatus, OrderStatus[]>> = {
    [PaymentStatus.COMPLETED]: [OrderStatus.PAID/* , OrderStatus.CANCELLED */],
    [PaymentStatus.FAILED]: [OrderStatus.PENDING, OrderStatus.CANCELLED], //background worker for order status failed
    [PaymentStatus.EXPIRED]: [OrderStatus.CANCELLED] //for background can delight it
}

export const paymentService = {
    async create(tx: Prisma.TransactionClient, orderId: string, totalAmount: Decimal, method: string) {
        if (!method) {
            throw new AppError(404, 'Payment Method is null')
        }

        return tx.payment.create(
            {
                data: {
                    orderId,
                    status: PaymentStatus.PENDING,
                    method,
                    amount: totalAmount,
                },
            }
        )
    },
    async update(userId: string, orderId: string, paymentId: string, status: PaymentStatus) {
        //receive body status of payment paid or failed
        //Transaction/Idempotency ควรมีอยู่เพื่อป้องกันกดจ่ายซ้ำๆ

        //check case return inventory ซ้ำ
        return prisma.$transaction(async (tx) => {
            const payment = await tx.payment.findFirst({
                where: {
                    id: paymentId,
                    orderId,
                    status: PaymentStatus.PENDING,
                    order: { userId }
                },
                include: { order: true }
            })

            if (!payment) {
                throw new AppError(404, 'Not found payment')
            }

            //check expires order
            if (!payment.order.expiresAt) {
                throw new AppError(404, 'ExpiresAt is null')
            }

            if (
                status !== PaymentStatus.COMPLETED &&
                status !== PaymentStatus.FAILED
            ) {
                throw new Error("Invalid payment status");
            }

            const now = new Date();

            const isExpired = payment.order.expiresAt <= now;

            const paymentStatus = isExpired
                ? PaymentStatus.EXPIRED
                : status;

            const allowedStatuses = ALLOWED_STATUS_TRANSITIONS[paymentStatus];

            if (!allowedStatuses) {
                throw new Error("Invalid payment status");
            }

            const orderStatus = isExpired
                ? OrderStatus.CANCELLED
                : paymentStatus === PaymentStatus.COMPLETED
                    ? OrderStatus.PAID
                    : OrderStatus.PENDING;

            if (!allowedStatuses.includes(orderStatus)) {
                throw new Error("Invalid order status transition");
            }

            const paidAt = paymentStatus === PaymentStatus.COMPLETED
                ? now
                : null;

            const order = await tx.order.findFirstOrThrow({
                where: { id: orderId },
                include: { items: true }
            })

            //update order
            await tx.order.update({
                where: { id: orderId },
                data: {
                    status: orderStatus,
                    cancelledReason: paymentStatus === PaymentStatus.EXPIRED ? "PAYMENT_EXPIRED" : null
                }
            })
            
            //create transaction
            await tx.orderStatusLog.create({
                data: {
                    orderId: order.id,
                    changedBy: userId,
                    fromStatus: order.status,
                    toStatus: orderStatus
                }
            })

            //if order expired return 
            if (isExpired) {
                const inventory = await inventoryService.return(tx, order.items);
                const reason = await inventoryReasonService.findByCode(
                    tx,
                    "EXPIRED_RESERVE",
                    TransactionType.IN,
                );
                await inventoryTransactionService.createReserveTransactions(
                    tx,
                    userId,
                    inventory,
                    reason
                );
            }

            return await tx.payment.update({
                where: { id: payment.id },
                data: {
                    status: paymentStatus,
                    paidAt
                }
            })
        })
    }
}