import { prisma } from "../../lib/prisma";
import { CreateItemCheckoutBody } from "../../schemas/ItemCheckout";
import { addressService } from "../address";
import { cartService } from "../cart";
import { inventoryService } from "../inventory";
import { inventoryReasonService } from "../inventoryReason";
import { inventoryTransactionService } from "../inventoryTransaction";
import { orderService } from "../order";
import { orderItemService } from "../orderItem";
import { orderStatusLogService } from "../orderstatusLog";
import { pricingService } from "../pricing";
import { TransactionType } from "../../generated/prisma/enums";
import { paymentService } from "../payment";
import { Cart } from "../../generated/prisma/client";

export const checkout = async (userId: string, items: CreateItemCheckoutBody, idempotencyKey: string) => {
    const result = await prisma.$transaction(async (tx) => {
        //lock row cart 
        // `SELECT id, version FROM cart WHERE user_id = ${userId} AND version = ${items.cartVersion} FOR UPDATE`
        const inventories =
            await tx.$queryRaw<Cart>`
                        SELECT id, version
                        FROM cart
                        WHERE user_id = ${userId}
                        FOR UPDATE
                    `;
        console.log(inventories)

        const existingOrder = await orderService.findByKey(tx, idempotencyKey, userId);

        if (existingOrder) {
            return {
                isExisting: true,
                order: existingOrder,
                payment: existingOrder.payment
            }
        }

        const cart = await cartService.getCheckoutCart(
            tx,
            userId,
            items
        );

        const address = await addressService.getCheckoutAddress(tx, userId, items.addressId);

        const price = await pricingService.calculateOrderAmount(cart.cartItems, items.shippingMethod);

        const reserve = await inventoryService.reserve(
            tx,
            cart.cartItems
        );

        //Idempotency or redis set ttl ควรมีอยู่
        const order = await orderService.create(
            tx,
            userId,
            address,
            items.shippingMethod,
            price,
            idempotencyKey
        );


        await orderItemService.createMany(
            tx,
            order.id,
            cart.cartItems
        );

        await orderStatusLogService.create(
            tx,
            userId,
            order.id,
            order.status
        );

        const reason = await inventoryReasonService.findByCode(
            tx,
            "RESERVE",
            TransactionType.OUT,
        );

        await inventoryTransactionService.createReserveTransactions(
            tx,
            userId,
            reserve,
            reason,
            order.id
        );

        await cartService.deleteCheckoutItems(
            tx,
            cart.cartId,
            items,
            items.cartVersion
        );

        const payment = await paymentService.create(
            tx,
            order.id,
            order.totalAmount,
            items.paymentMethod //not null
        )

        return {
            isExisting: false,
            order,
            payment
        };
    });


    // await reservationService.create(
    //     order.id
    // );

    return {
        isExisting: result.isExisting,
        order: result.order,
        payment: result.payment
        // paymentId: order.payment.id,
        // expiresAt: order.order.expiresAt
    };
};
