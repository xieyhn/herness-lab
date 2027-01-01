import type { ToolContext } from '../agent/tool-catalog.ts'
import z from 'zod'
import { defineTool } from '../agent/tool-catalog.ts'

export interface Shop {
  orders: Map<string, string>
}

export const orderTools = {
  read_order: defineTool({
    hasSideEffects: false,
    executionMode: 'parallel',
    description: '查询当前店铺的订单状态。',
    inputSchema: z.strictObject({
      orderId: z.string().min(1),
    }),
    async execute({ orderId }, { resource }: ToolContext<Shop>) {
      const status = resource.orders.get(orderId)
      if (status === undefined)
        return { type: 'error-text', value: '找不到该订单' }

      return {
        type: 'json',
        value: { orderId, status },
      }
    },
  }),
}
