import { afterAll, beforeEach, describe, expect, it } from "vitest";
import request from "supertest";
import bcrypt from "bcrypt";
import jwt from "jsonwebtoken";
import { randomUUID } from "node:crypto";
import app from "../src/app";
import config from "../src/config";
import { prisma } from "../src/lib/prisma";
import { checkout } from "../src/service/checkout";
import { Cart } from "../src/generated/prisma/client";
import {
    OrderStatus,
    PaymentStatus,
    Role,
    ShippingMethod,
    TransactionType,
} from "../src/generated/prisma/enums";

const cleanupDatabase = async () => {
    await prisma.inventoryTransaction.deleteMany();
    await prisma.orderStatusLog.deleteMany();
    await prisma.payment.deleteMany();
    await prisma.orderItem.deleteMany();
    await prisma.order.deleteMany();
    await prisma.cartItem.deleteMany();
    await prisma.cart.deleteMany();
    await prisma.inventory.deleteMany();
    await prisma.productVariant.deleteMany();
    await prisma.product.deleteMany();
    await prisma.category.deleteMany();
    await prisma.address.deleteMany();
    await prisma.inventoryTransactionReason.deleteMany();
    await prisma.user.deleteMany();
};

const signToken = (user: { id: string; username: string | null; role: Role }) =>
    jwt.sign(
        {
            sub: user.id,
            username: user.username ?? "user",
            role: user.role,
        },
        config.JWT_SECRET,
        { expiresIn: "1h" }
    );

describe("Checkout Service & API", () => {
    let userId: string;
    let userToken: string;
    let addressId: string;
    let categoryId: string;
    let productId: string;
    let variantId: string;
    let inventoryId: string;
    let cart: Cart;
    let cartItemId: string;
    let reserveReasonId: string;
    let idempotencyKey: string;

    beforeEach(async () => {
        await cleanupDatabase();

        const unique = randomUUID().slice(0, 8);
        const password = await bcrypt.hash("123456", 10);
        idempotencyKey = randomUUID();

        const user = await prisma.user.create({
            data: {
                email: `test-${unique}@example.com`,
                username: `test-${unique}`,
                password,
                role: Role.USER,
                isActive: true,
            },
        });
        userId = user.id;
        userToken = signToken(user);

        const address = await prisma.address.create({
            data: {
                userId,
                recipientName: "Test Customer",
                phone: "0812345678",
                addressLine: "1 Test Road",
                district: "Test District",
                province: "Bangkok",
                postalCode: "10100",
                isActive: true,
            },
        });
        addressId = address.id;

        const category = await prisma.category.create({
            data: { nameTh: "เสื้อ", nameEn: "Shirt", slug: `shirt-${unique}` },
        });
        categoryId = category.id;

        const product = await prisma.product.create({
            data: { name: "Checkout Shirt", categoryId },
        });
        productId = product.id;

        const variant = await prisma.productVariant.create({
            data: {
                productId,
                sku: `CHECKOUT-${unique}`,
                price: 200,
                unit: "ชิ้น",
                color: "Black",
                size: "M",
                inventory: { create: { quantity: 10, updatedAt: new Date() } },
            },
            include: { inventory: true },
        });
        variantId = variant.id;
        inventoryId = variant.inventory!.id;

        cart = await prisma.cart.create({ data: { userId } });
        const cartItem = await prisma.cartItem.create({
            data: { cartId: cart.id, variantId, quantity: 2 },
        });
        cartItemId = cartItem.id;

        const reserveReason = await prisma.inventoryTransactionReason.create({
            data: {
                code: "RESERVE",
                name: "Reserve stock for checkout",
                transactionType: TransactionType.OUT,
                isActive: true,
            },
        });
        reserveReasonId = reserveReason.id;
    });

    // =========================================================================
    // SERVICE TESTS: HAPPY PATH & PRICING
    // =========================================================================
    describe("checkout service - happy path & pricing", () => {
        it("creates order, items, status log, payment, inventory transaction, removes cart item and bumps cart version", async () => {
            const result = await checkout(
                userId,
                {
                    cartItemId: [cartItemId],
                    addressId,
                    shippingMethod: ShippingMethod.STANDARD,
                    paymentMethod: "PROMPTPAY",
                    cartVersion: cart.version,
                },
                idempotencyKey
            );

            expect(result.isExisting).toBe(false);
            expect(result.order.userId).toBe(userId);
            expect(result.order.status).toBe(OrderStatus.PENDING);
            expect(result.order.idempotencyKey).toBe(idempotencyKey);
            expect(Number(result.order.subtotalAmount)).toBe(400);
            expect(Number(result.order.shippingFee)).toBe(40);
            expect(Number(result.order.totalAmount)).toBe(440);
            expect(result.order.shippingName).toBe("Test Customer");
            expect(result.order.expiresAt).toBeInstanceOf(Date);

            // Payment
            expect(Array.isArray(result.payment)).toBe(false);
            if (!Array.isArray(result.payment)) {
                expect(result.payment.orderId).toBe(result.order.id);
                expect(result.payment.status).toBe(PaymentStatus.PENDING);
                expect(result.payment.method).toBe("PROMPTPAY");
                expect(Number(result.payment.amount)).toBe(440);
            }

            // Cart item deleted & cart version incremented
            await expect(
                prisma.cartItem.findUnique({ where: { id: cartItemId } })
            ).resolves.toBeNull();
            await expect(
                prisma.cart.findUnique({ where: { id: cart.id } })
            ).resolves.toMatchObject({ version: cart.version + 1 });

            // Inventory decremented (10 -> 8)
            await expect(
                prisma.inventory.findUnique({ where: { id: inventoryId } })
            ).resolves.toMatchObject({ quantity: 8 });

            // Order items snapshot
            await expect(
                prisma.orderItem.findMany({ where: { orderId: result.order.id } })
            ).resolves.toMatchObject([
                {
                    variantId,
                    productName: "Checkout Shirt",
                    quantity: 2,
                },
            ]);

            // Status log created
            await expect(
                prisma.orderStatusLog.findMany({ where: { orderId: result.order.id } })
            ).resolves.toMatchObject([
                {
                    fromStatus: null,
                    toStatus: OrderStatus.PENDING,
                    changedBy: userId,
                },
            ]);

            // Inventory transaction linked to orderId
            await expect(
                prisma.inventoryTransaction.findMany({
                    where: { orderId: result.order.id, reasonId: reserveReasonId },
                })
            ).resolves.toMatchObject([
                {
                    orderId: result.order.id,
                    inventoryId,
                    userId,
                    type: TransactionType.OUT,
                    quantity: 2,
                    beforeQuantity: 10,
                    afterQuantity: 8,
                    inputUnitName: "ชิ้น",
                },
            ]);
        });

        it("applies free shipping for STANDARD when subtotal >= 500", async () => {
            await prisma.cartItem.update({
                where: { id: cartItemId },
                data: { quantity: 3 }, // 3 * 200 = 600
            });

            const result = await checkout(
                userId,
                {
                    cartItemId: [cartItemId],
                    addressId,
                    shippingMethod: ShippingMethod.STANDARD,
                    paymentMethod: "PROMPTPAY",
                    cartVersion: cart.version,
                },
                idempotencyKey
            );

            expect(Number(result.order.subtotalAmount)).toBe(600);
            expect(Number(result.order.shippingFee)).toBe(0);
            expect(Number(result.order.totalAmount)).toBe(600);
        });

        it("charges 100 shipping fee for EXPRESS even when subtotal >= 500", async () => {
            await prisma.cartItem.update({
                where: { id: cartItemId },
                data: { quantity: 3 }, // 3 * 200 = 600
            });

            const result = await checkout(
                userId,
                {
                    cartItemId: [cartItemId],
                    addressId,
                    shippingMethod: ShippingMethod.EXPRESS,
                    paymentMethod: "PROMPTPAY",
                    cartVersion: cart.version,
                },
                idempotencyKey
            );

            expect(Number(result.order.subtotalAmount)).toBe(600);
            expect(Number(result.order.shippingFee)).toBe(100);
            expect(Number(result.order.totalAmount)).toBe(700);
        });

        it("only checks out selected cart items and keeps unselected items in cart", async () => {
            const secondVariant = await prisma.productVariant.create({
                data: {
                    productId,
                    sku: `KEEP-${randomUUID().slice(0, 8)}`,
                    price: 300,
                    unit: "ชิ้น",
                    color: "White",
                    size: "L",
                    inventory: { create: { quantity: 5, updatedAt: new Date() } },
                },
                include: { inventory: true },
            });

            const unselectedCartItem = await prisma.cartItem.create({
                data: { cartId: cart.id, variantId: secondVariant.id, quantity: 1 },
            });

            const result = await checkout(
                userId,
                {
                    cartItemId: [cartItemId],
                    addressId,
                    shippingMethod: ShippingMethod.STANDARD,
                    paymentMethod: "PROMPTPAY",
                    cartVersion: cart.version,
                },
                idempotencyKey
            );

            expect(result.isExisting).toBe(false);

            // Selected item removed, unselected item untouched
            await expect(
                prisma.cartItem.findUnique({ where: { id: cartItemId } })
            ).resolves.toBeNull();
            await expect(
                prisma.cartItem.findUnique({ where: { id: unselectedCartItem.id } })
            ).resolves.toMatchObject({ id: unselectedCartItem.id, quantity: 1 });

            // Unselected variant stock untouched
            await expect(
                prisma.inventory.findUnique({
                    where: { id: secondVariant.inventory!.id },
                })
            ).resolves.toMatchObject({ quantity: 5 });
        });
    });

    // =========================================================================
    // SERVICE TESTS: IDEMPOTENCY
    // =========================================================================
    describe("checkout service - idempotency", () => {
        it("returns existing order without duplicating order or re-deducting stock when retried with same idempotencyKey", async () => {
            const payload = {
                cartItemId: [cartItemId],
                addressId,
                shippingMethod: ShippingMethod.STANDARD,
                paymentMethod: "PROMPTPAY",
                cartVersion: cart.version,
            };

            const first = await checkout(userId, payload, idempotencyKey);
            const second = await checkout(userId, payload, idempotencyKey);

            expect(first.isExisting).toBe(false);
            expect(second.isExisting).toBe(true);
            expect(second.order.id).toBe(first.order.id);
            expect(Array.isArray(second.payment)).toBe(true);
            if (Array.isArray(second.payment)) {
                expect(second.payment).toHaveLength(1);
                expect(second.payment[0].orderId).toBe(first.order.id);
            }

            // Verify no duplicate records or double deduction
            await expect(prisma.order.count()).resolves.toBe(1);
            await expect(prisma.payment.count()).resolves.toBe(1);
            await expect(prisma.inventoryTransaction.count()).resolves.toBe(1);
            await expect(
                prisma.inventory.findUnique({ where: { id: inventoryId } })
            ).resolves.toMatchObject({ quantity: 8 });
            await expect(
                prisma.cart.findUnique({ where: { id: cart.id } })
            ).resolves.toMatchObject({ version: cart.version + 1 });
        });

        it("handles concurrent requests with the same idempotencyKey safely without duplicate orders", async () => {
            const payload = {
                cartItemId: [cartItemId],
                addressId,
                shippingMethod: ShippingMethod.STANDARD,
                paymentMethod: "PROMPTPAY",
                cartVersion: cart.version,
            };

            const results = await Promise.all([
                checkout(userId, payload, idempotencyKey),
                checkout(userId, payload, idempotencyKey),
                checkout(userId, payload, idempotencyKey),
            ]);

            const created = results.filter((r) => !r.isExisting);
            const existing = results.filter((r) => r.isExisting);

            expect(created).toHaveLength(1);
            expect(existing).toHaveLength(2);

            const orderId = created[0].order.id;
            results.forEach((r) => expect(r.order.id).toBe(orderId));

            await expect(prisma.order.count()).resolves.toBe(1);
            await expect(prisma.payment.count()).resolves.toBe(1);
            await expect(
                prisma.inventory.findUnique({ where: { id: inventoryId } })
            ).resolves.toMatchObject({ quantity: 8 });
        });
    });

    // =========================================================================
    // SERVICE TESTS: VALIDATION & TRANSACTION ROLLBACK
    // =========================================================================
    describe("checkout service - validation & rollback", () => {
        const expectFullRollback = async (expectedCartQty = 2, expectedStock = 10) => {
            await expect(prisma.order.count()).resolves.toBe(0);
            await expect(prisma.orderItem.count()).resolves.toBe(0);
            await expect(prisma.orderStatusLog.count()).resolves.toBe(0);
            await expect(prisma.payment.count()).resolves.toBe(0);
            await expect(prisma.inventoryTransaction.count()).resolves.toBe(0);
            await expect(
                prisma.inventory.findUnique({ where: { id: inventoryId } })
            ).resolves.toMatchObject({ quantity: expectedStock });
            await expect(
                prisma.cartItem.findUnique({ where: { id: cartItemId } })
            ).resolves.toMatchObject({ quantity: expectedCartQty });
            await expect(
                prisma.cart.findUnique({ where: { id: cart.id } })
            ).resolves.toMatchObject({ version: cart.version });
        };

        it("rolls back all changes when stock is insufficient", async () => {
            await prisma.cartItem.update({
                where: { id: cartItemId },
                data: { quantity: 11 },
            });

            await expect(
                checkout(
                    userId,
                    {
                        cartItemId: [cartItemId],
                        addressId,
                        shippingMethod: ShippingMethod.EXPRESS,
                        paymentMethod: "PROMPTPAY",
                        cartVersion: cart.version,
                    },
                    idempotencyKey
                )
            ).rejects.toMatchObject({
                statusCode: 409,
                message: expect.stringContaining("Insufficient stock"),
            });

            await expectFullRollback(11, 10);
        });

        it("rolls back when address does not exist or belongs to another user", async () => {
            const otherUser = await prisma.user.create({
                data: {
                    email: `other-${randomUUID().slice(0, 8)}@example.com`,
                    username: `other-${randomUUID().slice(0, 8)}`,
                    password: "hash",
                    role: Role.USER,
                },
            });
            const otherAddress = await prisma.address.create({
                data: {
                    userId: otherUser.id,
                    recipientName: "Other",
                    phone: "0899999999",
                    addressLine: "99 Other Rd",
                    district: "Other",
                    province: "Bangkok",
                    postalCode: "10200",
                },
            });

            await expect(
                checkout(
                    userId,
                    {
                        cartItemId: [cartItemId],
                        addressId: otherAddress.id,
                        shippingMethod: ShippingMethod.STANDARD,
                        paymentMethod: "PROMPTPAY",
                        cartVersion: cart.version,
                    },
                    idempotencyKey
                )
            ).rejects.toMatchObject({
                statusCode: 404,
                message: "Address not found",
            });

            await expectFullRollback();
        });

        it("rolls back when address is inactive", async () => {
            await prisma.address.update({
                where: { id: addressId },
                data: { isActive: false },
            });

            await expect(
                checkout(
                    userId,
                    {
                        cartItemId: [cartItemId],
                        addressId,
                        shippingMethod: ShippingMethod.STANDARD,
                        paymentMethod: "PROMPTPAY",
                        cartVersion: cart.version,
                    },
                    idempotencyKey
                )
            ).rejects.toMatchObject({
                statusCode: 404,
                message: "Address not found",
            });

            await expectFullRollback();
        });

        it("rolls back when cart item is not found", async () => {
            await expect(
                checkout(
                    userId,
                    {
                        cartItemId: ["00000000-0000-0000-0000-000000000000"],
                        addressId,
                        shippingMethod: ShippingMethod.STANDARD,
                        paymentMethod: "PROMPTPAY",
                        cartVersion: cart.version,
                    },
                    idempotencyKey
                )
            ).rejects.toMatchObject({
                statusCode: 404,
                message: "One or more cart items were not found",
            });

            await expectFullRollback();
        });

        it("rolls back when product is inactive", async () => {
            await prisma.product.update({
                where: { id: productId },
                data: { isActive: false },
            });

            await expect(
                checkout(
                    userId,
                    {
                        cartItemId: [cartItemId],
                        addressId,
                        shippingMethod: ShippingMethod.STANDARD,
                        paymentMethod: "PROMPTPAY",
                        cartVersion: cart.version,
                    },
                    idempotencyKey
                )
            ).rejects.toMatchObject({
                statusCode: 400,
                message: expect.stringContaining("no longer available"),
            });

            await expectFullRollback();
        });

        it("rolls back when variant is inactive", async () => {
            await prisma.productVariant.update({
                where: { id: variantId },
                data: { isActive: false },
            });

            await expect(
                checkout(
                    userId,
                    {
                        cartItemId: [cartItemId],
                        addressId,
                        shippingMethod: ShippingMethod.STANDARD,
                        paymentMethod: "PROMPTPAY",
                        cartVersion: cart.version,
                    },
                    idempotencyKey
                )
            ).rejects.toMatchObject({
                statusCode: 400,
                message: expect.stringContaining("no longer available"),
            });

            await expectFullRollback();
        });

        it("rolls back all changes when cartVersion is stale (optimistic lock conflict)", async () => {
            await expect(
                checkout(
                    userId,
                    {
                        cartItemId: [cartItemId],
                        addressId,
                        shippingMethod: ShippingMethod.STANDARD,
                        paymentMethod: "PROMPTPAY",
                        cartVersion: cart.version + 99,
                    },
                    idempotencyKey
                )
            ).rejects.toMatchObject({
                statusCode: 409,
                message: expect.stringContaining("Cart was modified"),
            });

            await expectFullRollback();
        });

        it("rolls back all changes when RESERVE inventory reason is missing or inactive", async () => {
            await prisma.inventoryTransactionReason.update({
                where: { id: reserveReasonId },
                data: { isActive: false },
            });

            await expect(
                checkout(
                    userId,
                    {
                        cartItemId: [cartItemId],
                        addressId,
                        shippingMethod: ShippingMethod.STANDARD,
                        paymentMethod: "PROMPTPAY",
                        cartVersion: cart.version,
                    },
                    idempotencyKey
                )
            ).rejects.toMatchObject({
                statusCode: 500,
                message: expect.stringContaining("RESERVE"),
            });

            await expectFullRollback();
        });
    });

    // =========================================================================
    // SERVICE TESTS: CONCURRENCY
    // =========================================================================
    describe("checkout service - concurrency", () => {
        it("prevents overselling when two users concurrently checkout the last available stock", async () => {
            // Set stock to 3; User 1 wants 2, User 2 wants 2 -> only one can succeed
            await prisma.inventory.update({
                where: { id: inventoryId },
                data: { quantity: 3 },
            });

            const unique = randomUUID().slice(0, 8);
            const secondUser = await prisma.user.create({
                data: {
                    email: `buyer2-${unique}@example.com`,
                    username: `buyer2-${unique}`,
                    password: "hash",
                    role: Role.USER,
                },
            });
            const secondAddress = await prisma.address.create({
                data: {
                    userId: secondUser.id,
                    recipientName: "Buyer Two",
                    phone: "0822222222",
                    addressLine: "2 Test Road",
                    district: "Test District",
                    province: "Bangkok",
                    postalCode: "10100",
                },
            });
            const secondCart = await prisma.cart.create({
                data: { userId: secondUser.id },
            });
            const secondCartItem = await prisma.cartItem.create({
                data: { cartId: secondCart.id, variantId, quantity: 2 },
            });

            const settled = await Promise.allSettled([
                checkout(
                    userId,
                    {
                        cartItemId: [cartItemId],
                        addressId,
                        shippingMethod: ShippingMethod.STANDARD,
                        paymentMethod: "PROMPTPAY",
                        cartVersion: cart.version,
                    },
                    randomUUID()
                ),
                checkout(
                    secondUser.id,
                    {
                        cartItemId: [secondCartItem.id],
                        addressId: secondAddress.id,
                        shippingMethod: ShippingMethod.STANDARD,
                        paymentMethod: "PROMPTPAY",
                        cartVersion: secondCart.version,
                    },
                    randomUUID()
                ),
            ]);

            const fulfilled = settled.filter((r) => r.status === "fulfilled");
            const rejected = settled.filter((r) => r.status === "rejected");

            expect(fulfilled).toHaveLength(1);
            expect(rejected).toHaveLength(1);
            if (rejected[0].status === "rejected") {
                expect(rejected[0].reason).toMatchObject({
                    statusCode: 409,
                    message: expect.stringContaining("Insufficient stock"),
                });
            }

            await expect(prisma.order.count()).resolves.toBe(1);
            await expect(
                prisma.inventory.findUnique({ where: { id: inventoryId } })
            ).resolves.toMatchObject({ quantity: 1 });
        });

        it("prevents double checkout when same user fires two concurrent requests with different idempotency keys", async () => {
            const payload = {
                cartItemId: [cartItemId],
                addressId,
                shippingMethod: ShippingMethod.STANDARD,
                paymentMethod: "PROMPTPAY",
                cartVersion: cart.version,
            };

            const settled = await Promise.allSettled([
                checkout(userId, payload, randomUUID()),
                checkout(userId, payload, randomUUID()),
            ]);

            const fulfilled = settled.filter((r) => r.status === "fulfilled");
            const rejected = settled.filter((r) => r.status === "rejected");

            expect(fulfilled).toHaveLength(1);
            expect(rejected).toHaveLength(1);

            await expect(prisma.order.count()).resolves.toBe(1);
            await expect(
                prisma.inventory.findUnique({ where: { id: inventoryId } })
            ).resolves.toMatchObject({ quantity: 8 });
        });
    });

    // =========================================================================
    // API INTEGRATION TESTS (POST /api/checkout)
    // =========================================================================
    describe("POST /api/checkout (API Integration)", () => {
        it("returns 201 and creates order for a valid authenticated USER request", async () => {
            const res = await request(app)
                .post("/api/checkout")
                .set("Authorization", `Bearer ${userToken}`)
                .set("idempotency-key", idempotencyKey)
                .send({
                    cartItemId: [cartItemId],
                    addressId,
                    shippingMethod: ShippingMethod.STANDARD,
                    paymentMethod: "PROMPTPAY",
                    cartVersion: cart.version,
                });

            expect(res.status).toBe(201);
            expect(res.body.isExisting).toBe(false);
            expect(res.body.order).toMatchObject({
                userId,
                status: OrderStatus.PENDING,
                idempotencyKey,
            });
            expect(Number(res.body.order.totalAmount)).toBe(440);
            expect(res.body.payment).toMatchObject({
                orderId: res.body.order.id,
                status: PaymentStatus.PENDING,
                method: "PROMPTPAY",
            });
        });

        it("returns 401 when Authorization header is missing", async () => {
            const res = await request(app)
                .post("/api/checkout")
                .set("idempotency-key", idempotencyKey)
                .send({
                    cartItemId: [cartItemId],
                    addressId,
                    shippingMethod: ShippingMethod.STANDARD,
                    paymentMethod: "PROMPTPAY",
                    cartVersion: cart.version,
                });

            expect(res.status).toBe(401);
        });

        it("returns 403 when authenticated user has ADMIN role instead of USER", async () => {
            const admin = await prisma.user.create({
                data: {
                    email: `admin-${randomUUID().slice(0, 8)}@example.com`,
                    username: `admin-${randomUUID().slice(0, 8)}`,
                    password: "hash",
                    role: Role.ADMIN,
                },
            });
            const adminToken = signToken(admin);

            const res = await request(app)
                .post("/api/checkout")
                .set("Authorization", `Bearer ${adminToken}`)
                .set("idempotency-key", idempotencyKey)
                .send({
                    cartItemId: [cartItemId],
                    addressId,
                    shippingMethod: ShippingMethod.STANDARD,
                    paymentMethod: "PROMPTPAY",
                    cartVersion: cart.version,
                });

            expect(res.status).toBe(403);
        });

        it("returns 400 when idempotency-key header is missing", async () => {
            const res = await request(app)
                .post("/api/checkout")
                .set("Authorization", `Bearer ${userToken}`)
                .send({
                    cartItemId: [cartItemId],
                    addressId,
                    shippingMethod: ShippingMethod.STANDARD,
                    paymentMethod: "PROMPTPAY",
                    cartVersion: cart.version,
                });

            expect(res.status).toBe(400);
            expect(res.body.message).toBe("Idempotency key is required");
        });

        it("returns 400 when request body fails schema validation", async () => {
            const res = await request(app)
                .post("/api/checkout")
                .set("Authorization", `Bearer ${userToken}`)
                .set("idempotency-key", idempotencyKey)
                .send({
                    cartItemId: [],
                    addressId: "not-a-uuid",
                    shippingMethod: "INVALID",
                    paymentMethod: "BANK TRANSFER 123",
                    cartVersion: 0,
                });

            expect(res.status).toBe(400);
        });

        it("returns 409 when stock is insufficient", async () => {
            await prisma.cartItem.update({
                where: { id: cartItemId },
                data: { quantity: 99 },
            });

            const res = await request(app)
                .post("/api/checkout")
                .set("Authorization", `Bearer ${userToken}`)
                .set("idempotency-key", idempotencyKey)
                .send({
                    cartItemId: [cartItemId],
                    addressId,
                    shippingMethod: ShippingMethod.STANDARD,
                    paymentMethod: "PROMPTPAY",
                    cartVersion: cart.version,
                });

            expect(res.status).toBe(409);
            expect(res.body.message).toContain("Insufficient stock");
        });
    });
});

afterAll(async () => {
    await prisma.$disconnect();
});
