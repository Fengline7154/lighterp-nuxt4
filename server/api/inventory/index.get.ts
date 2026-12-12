import { createInventoryApplication } from "~~/server/application/inventory.application";
import { usePrisma } from "~~/server/config/prisma";
import { requirePermission } from "~~/server/utils/requirePermission";

export default defineEventHandler(async (event) => {
  await requirePermission(event, "inventory:view");

  const query = getQuery(event);
  const params = {
    page: Number(query.page) || 1,
    limit: Number(query.limit) || 10,
    sortField: (query.sortField as string) || "updatedAt",
    sortDir: (query.sortDir as string) || "desc",
    keyword: (query.keyword as string) || "",
  };

  const app = createInventoryApplication(usePrisma());
  return await app.getList(params);
});
