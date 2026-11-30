import { z } from "zod";
import { PaymentStatus } from "../generated/prisma/enums";

export const updatePaymentBody = z.object({
    orderId: z.uuid({
        message: "Invalid order id",
    }),
    status: z.enum(PaymentStatus, {
        message: "Invalid payment status",
    })
});

export type UpdatePaymentBody = z.infer<
    typeof updatePaymentBody
>;