// server/services/material-shortage.service.ts
import type { PrismaClient } from "~~/prisma/generated/client";
import { createBomRepository } from "~~/server/repositories/postgres/bom.repository";
import { createInventoryRepository } from "~~/server/repositories/postgres/inventory.repository";
import { createOrderRepository } from "~~/server/repositories/postgres/order.repository";
import { createPurchaseOrderRepository } from "~~/server/repositories/postgres/purchase-order.repository";
import {
  createDecimal,
  type IDecimal,
} from "~~/shared/mappers/baseRepoType/decimal";

/** 单条需求来源（缺料分析详情用） */
export interface MaterialDemandSource {
  orderCode: string;
  demand: string;
  source: string;
}

/** 单个物料的缺口快照 */
export interface MaterialShortageEntry {
  productId: string;
  /** 净需求：进行中订单按 BOM 逐层展开后的需求量 */
  demand: IDecimal;
  /** 总库存 Inventory.quantity */
  stock: IDecimal;
  /** 已预留 Inventory.reservedQty（仅展示，不参与缺口计算） */
  reserved: IDecimal;
  /** 在途：采购已下单未入库量 */
  inTransit: IDecimal;
  /** 缺口 = max(0, 需求 − 总库存) */
  shortage: IDecimal;
  /** 预计缺口 = max(0, 需求 − 总库存 − 在途) */
  expectedShortage: IDecimal;
  /** 需求来源明细 */
  sources: MaterialDemandSource[];
}

/**
 * 物料缺口计算服务（全系统唯一口径）
 *
 * 该服务只依赖数据层，供应用层与各业务服务复用，避免多处各自实现导致口径漂移。
 *
 * 口径：
 * - 净需求 D：进行中订单（APPROVED / PRODUCING）按剩余需求数量逐层展开 BOM
 * - 总库存 S：Inventory.quantity
 * - 缺口 = max(0, D − S)；预计缺口 = max(0, D − S − 在途)
 *
 * 分层规则：每层都记录自身需求与缺口，仅把"未被本层库存覆盖的部分"继续向下展开，
 * 因此半成品与底层物料都能各自呈现缺口。
 */
export const createMaterialShortageService = (prisma: PrismaClient) => {
  const orderRepo = createOrderRepository(prisma);
  const bomRepo = createBomRepository(prisma);
  const invRepo = createInventoryRepository(prisma);
  const purchaseOrderRepo = createPurchaseOrderRepository(prisma);

  return {
    /**
     * 计算物料缺口
     *
     * @param options.orderId 仅统计指定订单（订单内物料需求分析用）
     * @returns entries 按产品 ID 索引的缺口快照；totalOrders 参与统计的订单数
     */
    async compute(
      options: { orderId?: string; includeProductIds?: string[] } = {},
    ) {
      const entries = new Map<string, MaterialShortageEntry>();

      const ensure = (productId: string): MaterialShortageEntry => {
        let entry = entries.get(productId);
        if (!entry) {
          entry = {
            productId,
            demand: createDecimal(0),
            stock: createDecimal(0),
            reserved: createDecimal(0),
            inTransit: createDecimal(0),
            shortage: createDecimal(0),
            expectedShortage: createDecimal(0),
            sources: [],
          };
          entries.set(productId, entry);
        }
        return entry;
      };

      // 预载库存，供递归过程判断本层可覆盖量
      const inventories = await invRepo.findAll();
      const stockMap = new Map<
        string,
        { quantity: IDecimal; reserved: IDecimal }
      >();
      for (const inv of inventories) {
        stockMap.set(inv.productId, {
          quantity: createDecimal(String(inv.quantity)),
          reserved: createDecimal(String(inv.reservedQty)),
        });
      }

      // 子 BOM 查询结果缓存，避免同一物料重复查询
      const subBomCache = new Map<string, any>();
      const findSubBom = async (productId: string) => {
        if (subBomCache.has(productId)) return subBomCache.get(productId);
        const bom = await bomRepo.findActiveByProductId(productId);
        subBomCache.set(productId, bom);
        return bom;
      };

      /**
       * 递归展开某一层需求：记录本层需求，未被本层库存覆盖的部分继续下钻。
       *
       * TODO: 同一物料若在多条路径上出现，当前按每条路径独立比较库存（与改造前一致）。
       *       若后续需要严格 MRP 的"库存按顺序分配"，需要在此改为全局可分配余额。
       */
      const expand = async (
        productId: string,
        demand: IDecimal,
        orderCode: string,
        source: string,
        visited: Set<string>,
      ) => {
        if (demand.lte(0) || visited.has(productId)) return;
        visited.add(productId);

        const entry = ensure(productId);
        const stock = stockMap.get(productId)?.quantity ?? createDecimal(0);

        entry.demand = entry.demand.plus(demand);
        entry.sources.push({
          orderCode,
          demand: demand.toString(),
          source,
        });

        const uncovered = demand.minus(stock);
        if (uncovered.gt(0)) {
          const bom = await findSubBom(productId);
          if (bom) {
            for (const bomItem of bom.items) {
              const childDemand = createDecimal(
                String(bomItem.quantity),
              ).times(uncovered);
              await expand(
                bomItem.materialId,
                childDemand,
                orderCode,
                `${source} > BOM`,
                visited,
              );
            }
          }
        }

        visited.delete(productId);
      };

      // 1. 取出参与统计的进行中订单
      const orderWhere: Record<string, any> = {
        status: { in: ["APPROVED", "PRODUCING"] },
      };
      if (options.orderId) orderWhere.id = options.orderId;

      const orders = await orderRepo.findAll(orderWhere, {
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

      // 2. 逐订单逐明细展开物料需求
      for (const order of orders) {
        for (const item of order.items) {
          const remaining = createDecimal(String(item.quantity)).minus(
            createDecimal(String(item.fulfilledQuantity)),
          );
          if (remaining.lte(0)) continue;

          // 优先使用订单锁定的 BOM 快照，缺失时回退到产品当前非废弃 BOM；
          // 无任何 BOM 时不参与缺口计算
          const bom = item.bomId
            ? await bomRepo.findById(item.bomId, { items: true })
            : await findSubBom(item.productId);
          if (!bom) continue;

          for (const bomItem of bom.items) {
            const childDemand = createDecimal(String(bomItem.quantity)).times(
              remaining,
            );
            await expand(
              bomItem.materialId,
              childDemand,
              order.orderCode,
              `${item.productName}(BOM)`,
              new Set(),
            );
          }
        }
      }

      // 3. 汇总库存、在途并计算缺口
      // 无需求记录的物料（如成品自身、库存页上的其他产品）同样需要返回在途
      for (const productId of options.includeProductIds ?? []) {
        ensure(productId);
      }
      const productIds = [...entries.keys()];
      const inTransitMap =
        await purchaseOrderRepo.sumInTransitByProductIds(productIds);

      for (const entry of entries.values()) {
        const stockInfo = stockMap.get(entry.productId);
        entry.stock = stockInfo?.quantity ?? createDecimal(0);
        entry.reserved = stockInfo?.reserved ?? createDecimal(0);
        entry.inTransit =
          inTransitMap.get(entry.productId) ?? createDecimal(0);

        const shortage = entry.demand.minus(entry.stock);
        entry.shortage = shortage.gt(0) ? shortage : createDecimal(0);

        const expected = entry.demand
          .minus(entry.stock)
          .minus(entry.inTransit);
        entry.expectedShortage = expected.gt(0) ? expected : createDecimal(0);
      }

      return { entries, totalOrders: orders.length };
    },
  };
};
