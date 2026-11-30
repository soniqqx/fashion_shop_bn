import { AppError } from "../../lib/errors";
import { prisma } from "../../lib/prisma";
import { CreateCartItemBody, UpdateCartItemBody } from "../../schemas/cartItem";
import { getOrCreateActiveCartId } from "./helper";

export const cartItemService = {
    async findAll(userId: string) {
        const cartId = await getOrCreateActiveCartId(userId);
        const cart = await prisma.cart.findUnique({
            where: { id: cartId },
            select: {
                id: true,
                version: true,
                items: {
                    where: {
                        variant: { isActive: true },
                    },
                    include: {
                        variant: {
                            include: {
                                inventory: { select: { quantity: true } },
                                product: { select: { name: true, isActive: true } },
                            },
                        },
                    },
                    orderBy: { createdAt: "desc" },
                },
            },
        });

        return cart;
    },
    async findById(userId: string, itemId: string) {

        const cartItem = await prisma.cartItem.findFirst({
            where: {
                id: itemId,
                cart: { userId }
            },
            include: {
                variant: {
                    include: { product: true }
                }
            }
        });

        if (!cartItem) {
            throw new AppError(404, "Cart item not found");
        }

        return cartItem;
    },
    async create(userId: string, data: CreateCartItemBody) {
        return prisma.$transaction(async (tx) => {

            const cartId = await getOrCreateActiveCartId(userId, tx);

            const cart = await tx.cart.update({
                where: { id: cartId },
                data: { version: { increment: 1 } },
                select: { version: true },
            });

            const variant = await tx.productVariant.findUnique({
                where: { id: data.variantId },
                include: {
                    product: true,
                    inventory: true,
                },
            });

            if (!variant || !variant.product) {
                throw new AppError(404, "Product or variant not found");
            }

            if (!variant.product.isActive) {
                throw new AppError(
                    400,
                    `Product "${variant.product.name}" is no longer available`
                );
            }

            if (!variant.isActive) {
                throw new AppError(
                    400,
                    `Variant "${variant.id}" is no longer available`
                );
            }

            if (!variant.inventory) {
                throw new AppError(404, "Inventory not found");
            }

            const cartItem = await tx.cartItem.upsert({
                where: {
                    cartId_variantId: {
                        cartId,
                        variantId: data.variantId,
                    },
                },
                update: {
                    quantity: { increment: data.quantity },
                },
                create: {
                    cartId,
                    variantId: data.variantId,
                    quantity: data.quantity,
                },
            });

            if (cartItem.quantity > variant.inventory.quantity) {
                throw new AppError(400, "Insufficient stock");
            }

            return { cartItem, cartVersion: cart.version };
        });

    },

    async update(userId: string, itemId: string, data: UpdateCartItemBody) {
        return await prisma.$transaction(async (tx) => {

            const cartId = await getOrCreateActiveCartId(userId, tx);

            const cart = await tx.cart.update({
                where: { id: cartId },
                data: { version: { increment: 1 } },
                select: { version: true },
            });

            const cartItem = await tx.cartItem.findFirst({
                where: {
                    id: itemId,
                    cartId,
                    cart: { userId }
                },
                select: { id: true, variantId: true }
            });

            if (!cartItem) {
                throw new AppError(404, "Cart item not found");
            }

            const inventory = await tx.inventory.findFirst({
                where: { variantId: cartItem.variantId },
                select: { quantity: true }
            });

            if (!inventory) {
                throw new AppError(404, "Inventory not found");
            }

            if (data.quantity > inventory.quantity) {
                throw new AppError(400, "Insufficient stock");
            }

            const updatedCartItem = await tx.cartItem.update({
                where: { id: itemId },
                data: { quantity: data.quantity },
            });

            return { cartItem: updatedCartItem, cartVersion: cart.version };
        });
    },

    async delete(userId: string, itemId: string) {
        // ใช้ deleteMany ร่วมกับ Filter เพื่อลบใน Query เดียวอย่างปลอดภัย
        return await prisma.$transaction(async (tx) => {
            const cartId = await getOrCreateActiveCartId(userId, tx);

            const cart = await tx.cart.update({
                where: { id: cartId },
                data: { version: { increment: 1 } },
                select: { version: true },
            });

            const result = await tx.cartItem.deleteMany({
                where: {
                    id: itemId,
                    cartId,
                    cart: { userId }
                }
            });

            if (result.count === 0) {
                throw new AppError(404, "Cart item not found or unauthorized");
            }

            return {
                message: "Cart item deleted successfully",
                cartVersion: cart.version,
            };
        });
    }
}
