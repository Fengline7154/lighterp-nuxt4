// server/services/analytics.service.ts
import type { PrismaClient } from "~~/prisma/generated/client";
import { createBomRepository } from "~~/server/repositories/postgres/bom.repository";
import { createMaterialShortageService } from "~~/server/services/material-shortage.service";
import {
  createDecimal,
  type IDecimal,
} from "~~/shared/mappers/baseRepoType/decimal";

export const createAnalyticsService = (prisma: PrismaClient) => {
  const bomRepo = createBomRepository(prisma);
  const materialShortageService = createMaterialShortageService(prisma);

  return {
    /** 仪表盘汇总 */
    async getDashboard() {
      const [
        pendingOrders,
        producingOrders,
        todayReceipts,
        alerts,
        overStock,
        activeBoms,
      ] = await Promise.all([
        prisma.order.count({ where: { status: "PENDING" } }),
        prisma.order.count({ where: { status: "PRODUCING" } }),
        prisma.orderReceipt.aggregate({
          where: {
            createdAt: { gte: new Date(new Date().setHours(0, 0, 0, 0)) },
          },
          _sum: { quantity: true },
        }),
        prisma.inventoryAlert.findMany({
          include: {
            product: {
              include: {
                inventories: { select: { quantity: true } },
              },
            },
          },
        }),
        prisma.inventory.count({ where: { quantity: { gte: 1000 } } }),
        prisma.bom.count({ where: { status: "PUBLISHED" } }),
      ]);

      // 计算低于预警线的数量
      const lowStock = alerts.filter((alert) => {
        const qty = Number(alert.product.inventories[0]?.quantity || 0);
        return qty < Number(alert.threshold);
      }).length;

      return {
        pendingOrders,
        producingOrders,
        todayInbound: todayReceipts._sum.quantity
          ? String(todayReceipts._sum.quantity)
          : "0",
        lowStock,
        overStock,
        activeBoms,
      };
    },

    /** 订单概览 */
    async getOrderSummary() {
      const result = await prisma.order.groupBy({
        by: ["status"],
        _count: { id: true },
        _sum: { totalAmount: true },
        orderBy: { status: "asc" },
      });

      const total = result.reduce((s: number, r: any) => s + r._count.id, 0);

      return {
        total,
        items: result.map((r: any) => ({
          status: r.status,
          count: r._count.id,
          amount: r._sum.totalAmount ? String(r._sum.totalAmount) : "0",
          percentage:
            total > 0 ? ((r._count.id / total) * 100).toFixed(1) : "0",
        })),
      };
    },

    /** 库存概览 */
    async getInventorySummary() {
      const result = await prisma.inventory.aggregate({
        _count: { id: true },
        _sum: { quantity: true },
        _avg: { quantity: true },
        _min: { quantity: true },
        _max: { quantity: true },
      });

      return {
        totalSkus: result._count.id,
        totalQuantity: result._sum.quantity
          ? String(result._sum.quantity)
          : "0",
        avgQuantity: result._avg.quantity ? String(result._avg.quantity) : "0",
        minQuantity: result._min.quantity ? String(result._min.quantity) : "0",
        maxQuantity: result._max.quantity ? String(result._max.quantity) : "0",
      };
    },

    /** BOM 概览 */
    async getBomSummary() {
      const active = await prisma.bom.count({ where: { status: "PUBLISHED" } });
      const total = await prisma.bom.count();
      const byStatus = await prisma.bom.groupBy({
        by: ["status"],
        _count: { id: true },
      });

      return {
        total,
        active,
        byStatus: byStatus.map((b: any) => ({
          status: b.status,
          count: b._count.id,
        })),
      };
    },

    // ==================== getShortage（统一口径：净需求 − 总库存） ====================
    async getShortage() {
      const { entries, totalOrders } = await materialShortageService.compute();

      // 只返回存在缺口的物料
      const shortageEntries = [...entries.values()].filter((e) =>
        e.shortage.gt(0),
      );

      if (shortageEntries.length === 0) {
        return { shortages: [], totalOrders };
      }

      // 补充产品编码 / 名称 / 单位
      const products = await prisma.product.findMany({
        where: { id: { in: shortageEntries.map((e) => e.productId) } },
        select: { id: true, name: true, code: true, unit: true },
      });
      const productMap = new Map(products.map((p) => [p.id, p]));

      const shortages = shortageEntries.map((entry) => {
        const product = productMap.get(entry.productId);
        return {
          productId: entry.productId,
          productCode: product?.code || entry.productId,
          productName: product?.name || entry.productId,
          unit: product?.unit || "",
          demand: entry.demand.toString(),
          stock: entry.stock.toString(),
          reserved: entry.reserved.toString(),
          realShortage: entry.shortage.toString(),
          inTransit: entry.inTransit.toString(),
          expectedShortage: entry.expectedShortage.toString(),
          orderCount: new Set(entry.sources.map((s) => s.orderCode)).size,
        };
      });

      shortages.sort((a, b) => {
        const diff = createDecimal(b.realShortage).minus(
          createDecimal(a.realShortage),
        );
        return diff.gt(0) ? 1 : diff.lt(0) ? -1 : 0;
      });

      return { shortages, totalOrders };
    },

    // ==================== getShortageDetail（展到底，优先使用订单 BOM 快照） ====================
    async getShortageDetail(productId: string) {
      const producingOrders = await prisma.order.findMany({
        where: { status: { in: ["APPROVED", "PRODUCING"] } },
        include: {
          items: {
            select: {
              id: true,
              productId: true,
              productName: true,
              quantity: true,
              fulfilledQuantity: true,
              bomId: true,
            },
          },
        },
      });

      const details: Array<{
        orderCode: string;
        productName: string;
        demand: string;
        source: string;
      }> = [];

      // 展到底：递归查找目标物料在某个 BOM 中的需求量
      const findDemandInBom = async (
        targetProductId: string,
        bomId: string,
        parentQuantity: IDecimal,
        depth: number = 0,
      ): Promise<IDecimal> => {
        if (depth >= 10 || parentQuantity.lte(0)) return createDecimal(0);

        const bom = await prisma.bom.findUnique({
          where: { id: bomId },
          include: { items: true },
        });

        if (!bom || bom.items.length === 0) {
          // 无 BOM：如果当前 BOM 对应的产品就是目标物料
          return bomId === targetProductId ? parentQuantity : createDecimal(0);
        }

        let totalDemand = createDecimal(0);
        for (const bomItem of bom.items) {
          const childQty = createDecimal(String(bomItem.quantity)).times(
            parentQuantity,
          );

          if (bomItem.materialId === targetProductId) {
            totalDemand = totalDemand.plus(childQty);
            continue;
          }

          // 查子物料是否有子 BOM
          const subBom = await bomRepo.findActiveByProductId(
            bomItem.materialId,
          );
          if (subBom) {
            totalDemand = totalDemand.plus(
              await findDemandInBom(
                targetProductId,
                subBom.id,
                childQty,
                depth + 1,
              ),
            );
          }
        }
        return totalDemand;
      };

      for (const order of producingOrders) {
        for (const item of order.items) {
          const totalQty = createDecimal(String(item.quantity));
          const fulfilled = createDecimal(String(item.fulfilledQuantity));
          const remaining = totalQty.minus(fulfilled);
          if (remaining.lte(0)) continue;

          // 订单明细产品本身就是目标物料
          if (item.productId === productId) {
            details.push({
              orderCode: order.orderCode,
              productName: item.productName,
              demand: remaining.toString(),
              source: "直接订单",
            });
            continue;
          }

          // 优先用订单明细锁定的 bomId，没有则查标准 BOM
          let bomId = item.bomId;
          if (!bomId) {
            const publishedBom = await bomRepo.findActiveByProductId(
              item.productId,
            );
            if (publishedBom) bomId = publishedBom.id;
          }

          if (!bomId) continue;

          // 在 BOM 中查找目标物料的需求量
          const demandQty = await findDemandInBom(
            productId,
            bomId,
            remaining,
            0,
          );

          if (demandQty.gt(0)) {
            details.push({
              orderCode: order.orderCode,
              productName: item.productName,
              demand: demandQty.toString(),
              source: "BOM 展开",
            });
          }
        }
      }

      return details;
    },
    /** 员工综合工资汇总（工序报工 + 杂费报工） */
    async getWageSummary(params: {
      startDate?: string;
      endDate?: string;
      orderId?: string;
      workerId?: string;
      groupBy?: string;
    }) {
      const where: any = {};

      if (params.orderId) where.orderId = params.orderId;
      if (params.workerId) where.workerId = params.workerId;
      if (params.startDate || params.endDate) {
        where.createdAt = {};
        if (params.startDate) where.createdAt.gte = new Date(params.startDate);
        if (params.endDate)
          where.createdAt.lte = new Date(
            new Date(params.endDate).setHours(23, 59, 59, 999),
          );
      }

      // 并行查询两个数据源
      const [productionLogs, miscCosts] = await Promise.all([
        prisma.productionLog.findMany({
          where,
          include: {
            worker: { select: { id: true, code: true, name: true } },
            order: { select: { id: true, orderCode: true } },
            product: { select: { id: true, code: true, name: true } },
          },
          orderBy: { createdAt: "asc" },
        }),
        prisma.orderMiscCost.findMany({
          where: { ...where, status: "ACTIVE" },
          include: {
            worker: { select: { id: true, code: true, name: true } },
            order: { select: { id: true, orderCode: true } },
          },
          orderBy: { createdAt: "asc" },
        }),
      ]);

      // 合并为统一格式
      const records: any[] = [];

      for (const log of productionLogs) {
        records.push({
          type: "PRODUCTION",
          id: log.id,
          date: log.createdAt.toISOString().split("T")[0],
          description: log.processName,
          amount: Number(log.laborCost || 0),
          orderCode: log.order?.orderCode || null,
          workerId: log.workerId,
          workerName: log.worker?.name || "未指定",
          workerCode: log.worker?.code || null,
          orderId: log.orderId,
          productId: log.product?.id || null,
          productCode: log.product?.code || null,
          productName: log.product?.name || null,
        });
      }

      for (const cost of miscCosts) {
        records.push({
          type: "MISC",
          id: cost.id,
          date: cost.createdAt.toISOString().split("T")[0],
          description: cost.description,
          amount: Number(cost.amount),
          orderCode: cost.order?.orderCode || null,
          workerId: cost.workerId,
          workerName: cost.worker?.name || cost.workerName || "未指定",
          workerCode: cost.worker?.code || null,
          orderId: cost.orderId,
        });
      }

      // 分组聚合
      const groupBy = params.groupBy || "worker";
      const groups = new Map<string, any>();

      for (const record of records) {
        let key = "";
        if (groupBy === "worker") {
          key = record.workerId || record.workerName;
        } else if (groupBy === "order") {
          key = record.orderId || record.orderCode || "unbound";
        } else if (groupBy === "worker+order") {
          key = `${record.workerId || record.workerName}::${record.orderId || record.orderCode || "unbound"}`;
        } else {
          key = "all";
        }

        if (!groups.has(key)) {
          groups.set(key, {
            key,
            workerId: record.workerId,
            workerName: record.workerName,
            workerCode: record.workerCode,
            orderId: record.orderId,
            orderCode: record.orderCode,
            productionTotal: 0,
            miscTotal: 0,
            totalAmount: 0,
            productionCount: 0,
            miscCount: 0,
            records: [],
          });
        }

        const group = groups.get(key)!;
        if (record.type === "PRODUCTION") {
          group.productionTotal += record.amount;
          group.productionCount += 1;
        } else {
          group.miscTotal += record.amount;
          group.miscCount += 1;
        }
        group.totalAmount += record.amount;
        group.records.push(record);
      }

      // 按 totalAmount 降序
      const data = [...groups.values()].sort(
        (a, b) => b.totalAmount - a.totalAmount,
      );

      const summary = {
        totalAmount: records.reduce((s, r) => s + r.amount, 0),
        productionTotal: records
          .filter((r) => r.type === "PRODUCTION")
          .reduce((s, r) => s + r.amount, 0),
        miscTotal: records
          .filter((r) => r.type === "MISC")
          .reduce((s, r) => s + r.amount, 0),
        totalCount: records.length,
        groupCount: data.length,
      };

      return { data, summary };
    },
  };
};
