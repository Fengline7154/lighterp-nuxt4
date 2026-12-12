// server/repositories/postgres/purchase-order.repository.ts
import type {
  PrismaClient,
  PurchaseOrderStatus,
} from "~~/prisma/generated/client";
import { createPrismaBaseRepository } from "../base/prisma.base.repository";
import type { TxContext } from "~~/server/infrastructure/tx";
import {
  createDecimal,
  type IDecimal,
} from "~~/shared/mappers/baseRepoType/decimal";

export const createPurchaseOrderRepository = (prisma: PrismaClient) => {
  const baseRepo = createPrismaBaseRepository(prisma, "purchaseOrder");
  const getClient = (tx?: TxContext) => tx?.prisma ?? prisma;

  return {
    ...baseRepo,

    /** 创建采购单（含明细） */
    async createWithItems(
      data: {
        orderCode: string;
        supplierId: string;
        createdById: string;
        expectedDate?: Date;
        totalAmount: number | string;
        remark?: string;
        items: Array<{
          productId: string;
          productName: string;
          spec?: string;
          unit?: string;
          quantity: number | string;
          unitPrice: number | string;
        }>;
      },
      tx?: TxContext,
    ) {
      const client = getClient(tx);
      return client.purchaseOrder.create({
        data: {
          orderCode: data.orderCode,
          supplierId: data.supplierId,
          createdById: data.createdById,
          expectedDate: data.expectedDate,
          totalAmount: data.totalAmount,
          remark: data.remark,
          items: { create: data.items },
        },
        include: { items: true },
      });
    },

    /** 更新采购单状态 */
    async updateStatus(
      id: string,
      status: PurchaseOrderStatus,
      tx?: TxContext,
    ) {
      const client = getClient(tx);
      return client.purchaseOrder.update({ where: { id }, data: { status } });
    },

    /** 审批通过 */
    async approve(id: string, approvedById: string, tx?: TxContext) {
      const client = getClient(tx);
      return client.purchaseOrder.update({
        where: { id },
        data: { status: "APPROVED", approvedById, approvedAt: new Date() },
      });
    },

    /** 更新明细已入库数量 */
    async incrementReceivedQty(
      itemId: string,
      qty: number | string,
      tx?: TxContext,
    ) {
      const client = getClient(tx);
      return client.purchaseOrderItem.update({
        where: { id: itemId },
        data: { receivedQty: { increment: qty } },
      });
    },

    /**
     * 按产品汇总在途数量
     *
     * 在途 = 采购明细未入库量（quantity − receivedQty），
     * 仅统计已审批且尚未全部入库的采购单（APPROVED / PARTIAL）。
     *
     * TODO: 若未来需要按预计到货日分层展示在途，可在此增加 expectedDate 维度。
     *
     * @param productIds 需要统计的产品 ID，传空数组直接返回空 Map
     * @returns Map<产品ID, 在途数量>，仅包含在途大于 0 的产品
     */
    async sumInTransitByProductIds(
      productIds: string[],
      tx?: TxContext,
    ): Promise<Map<string, IDecimal>> {
      const inTransitMap = new Map<string, IDecimal>();
      if (productIds.length === 0) return inTransitMap;

      const client = getClient(tx);
      const rows = await client.purchaseOrderItem.groupBy({
        by: ["productId"],
        where: {
          productId: { in: productIds },
          order: { status: { in: ["APPROVED", "PARTIAL"] } },
        },
        _sum: { quantity: true, receivedQty: true },
      });

      for (const row of rows) {
        const purchased = createDecimal(String(row._sum.quantity ?? 0));
        const received = createDecimal(String(row._sum.receivedQty ?? 0));
        const outstanding = purchased.minus(received);
        if (outstanding.gt(0)) inTransitMap.set(row.productId, outstanding);
      }

      return inTransitMap;
    },

    /** 根据订单号查 ID */
    async findIdByOrderCode(
      orderCode: string,
      tx?: TxContext,
    ): Promise<string | null> {
      const client = getClient(tx);
      const order = await client.purchaseOrder.findFirst({
        where: { orderCode },
        select: { id: true },
      });
      return order?.id || null;
    },
  };
};
