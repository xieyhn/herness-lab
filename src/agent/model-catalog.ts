import type { LanguageModel } from 'ai'
import z from 'zod'

export type Model = Exclude<LanguageModel, string>

export const modelRefSchema = z.object({
  provider: z.string().min(1),
  modelId: z.string().min(1),
})

export type ModelRef = z.infer<typeof modelRefSchema>

export function createModelCatalog(models: Model[]) {
  const providers = new Map<string, Map<string, Model>>()

  for (const model of models) {
    const { provider, modelId } = modelRefSchema.parse(model)
    const entries = providers.get(provider) ?? new Map<string, Model>()

    if (entries.has(modelId))
      throw new Error(`模型「${provider} / ${modelId}」重复注册`)

    entries.set(modelId, model)
    providers.set(provider, entries)
  }

  function resolve({ provider, modelId }: ModelRef) {
    const model = providers.get(provider)?.get(modelId)

    if (!model)
      throw new Error(`模型「${provider} / ${modelId}」未注册`)

    return model
  }

  // 同名实例可能绑定了不同的请求设置，恢复时只能找回已注册的实例。
  function getModelRef(model: Model): ModelRef {
    const { provider, modelId } = model

    if (resolve(model) !== model)
      throw new Error(`请使用已注册的模型实例「${provider} / ${modelId}」`)

    return { provider, modelId }
  }

  return { resolve, getModelRef }
}
