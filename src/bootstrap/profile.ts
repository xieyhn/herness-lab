import { fileURLToPath } from 'node:url'

export const projectRootUrl = new URL('../../', import.meta.url).href

const profileBundles = new Map<string, readonly string[]>([
  [
    'web',
    ['base', 'web'],
  ],
])

export function loadProfile(name: string) {
  const bundles = profileBundles.get(name)

  if (!bundles)
    throw new Error(`找不到启动配置 ${name}`)

  const layers = bundles.map(bundle => ({
    name: bundle,
    patchPath: fileURLToPath(new URL(`bundles/${bundle}/cordis.patch.yml`, projectRootUrl)),
  }))

  return { name, layers }
}
