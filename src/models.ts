import type { DeepSeekLanguageModelChatOptions } from '@ai-sdk/deepseek'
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

export const flash = deepSeekModel('deepseek-flash')
export const pro = deepSeekModel('deepseek-v4-pro')
