import type { DeepSeekLanguageModelChatOptions } from '@ai-sdk/deepseek'
import type { LanguageModel } from 'ai'
import { deepSeek } from '@ai-sdk/deepseek'
import { defaultSettingsMiddleware, wrapLanguageModel } from 'ai'

const deepSeekSettings = defaultSettingsMiddleware({
  settings: {
    providerOptions: {
      deepseek: {
        thinking: { type: 'disabled' },
      } satisfies DeepSeekLanguageModelChatOptions,
    },
  },
})

function deepSeekModel(id: string) {
  return wrapLanguageModel({
    model: deepSeek(id),
    middleware: deepSeekSettings,
  })
}

export type ModelCatalog = Map<string, Exclude<LanguageModel, string>>

export const models: ModelCatalog = new Map()

models.set('deepseek/flash', deepSeekModel('deepseek-flash'))

models.set('deepseek/v4-pro', deepSeekModel('deepseek-v4-pro'))
