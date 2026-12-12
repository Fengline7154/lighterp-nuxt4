// server/api/orders/[id]/material-requirements.get.ts
import { usePrisma } from "~~/server/config/prisma";
import { createBomRepository } from "~~/server/repositories/postgres/bom.repository";
import { createPurchaseOrderRepository } from "~~/server/repositories/postgres/purchase-order.repository";
import { requirePermission } from "~~/server/utils/requirePermission";

export default defineEventHandler(async (event) => {
  await requirePermission(event, "bom:view");

  const orderId = getRouterParam(event, "id")!;
  const prisma = usePrisma();

  const order = await prisma.order.findUnique({
    where: { id: orderId },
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
  if (!order) throw createError({ statusCode: 404 });

  const bomRepo = createBomRepository(prisma);
  const purchaseOrderRepo = createPurchaseOrderRepository(prisma);

  // 1. 汇总 BOM 直接子物料需求（不展到底）
  const materialMap = new Map<
    string,
    { productName: string; demand: number }
  >();

  for (const item of order.items) {
    let bomId: string | null = item.bomId;
    if (!bomId) {
      const publishedBom = await bomRepo.findActiveByProductId(item.productId);
      if (publishedBom) bomId = publishedBom.id;
    }
    if (!bomId) continue;

    // 按剩余需求计算，与库存页 / 缺料分析口径保持一致
    const remaining = Number(item.quantity) - Number(item.fulfilledQuantity);
    if (remaining <= 0) continue;

    const bom = await prisma.bom.findUnique({
      where: { id: bomId },
      include: {
        items: {
          include: {
            material: { select: { name: true } },
          },
        },
      },
    });
    if (!bom) continue;

    for (const bomItem of bom.items) {
      const demand = Number(bomItem.quantity) * remaining;
      const materialId = bomItem.materialId;
      const existing = materialMap.get(materialId);
      materialMap.set(materialId, {
        productName: bomItem.material?.name || bomItem.materialName,
        demand: (existing?.demand || 0) + demand,
      });
    }
  }

  // 2. 补产品名并查库存
  const productIds = [...materialMap.keys()];
  const products = await prisma.product.findMany({
    where: { id: { in: productIds } },
    select: { id: true, name: true, unit: true, category: true },
  });
  const productMap = new Map(products.map((p) => [p.id, p]));

  const inventories = await prisma.inventory.findMany({
    where: { productId: { in: productIds } },
  });
  const invMap = new Map(inventories.map((i) => [i.productId, i]));

  // 在途（采购已下单未入库量）
  const inTransitMap =
    await purchaseOrderRepo.sumInTransitByProductIds(productIds);

  // 3. 统一口径：缺口 = max(0, 需求 − 总库存)，预计缺口再扣在途
  const result = [...materialMap.entries()].map(([materialId, data]) => {
    const product = productMap.get(materialId);
    const inv = invMap.get(materialId);
    const stock = inv ? Number(inv.quantity) : 0;
    const reserved = inv ? Number(inv.reservedQty) : 0;
    const inTransitDecimal = inTransitMap.get(materialId);
    const inTransit = inTransitDecimal ? Number(inTransitDecimal.toString()) : 0;
    const demand = data.demand;

    return {
      productId: materialId,
      productName: product?.name || data.productName || materialId,
      unit: product?.unit || "",
      category: product?.category || "",
      demand,
      stock,
      reserved,
      inTransit,
      shortage: Math.max(0, demand - stock),
      expectedShortage: Math.max(0, demand - stock - inTransit),
    };
  });

  return { data: result };
});
