import path from 'node:path'

const profiles: { [key: string]: { bundles: string[] } } = {
  web: {
    bundles: ['base', 'web'],
  },
}

export function loadProfile(name: string) {
  const bundles = profiles[name]?.bundles

  if (!bundles) {
    throw new Error(`Profile "${name}" not found`)
  }

  const bundlesRoot = path.resolve(import.meta.dirname, '../', 'bundles')

  const layers = bundles.map(bundle => ({
    name: bundle,
    patchPath: path.resolve(bundlesRoot, bundle, 'cordis.patch.yml'),
  }))

  return {
    name,
    layers,
  }
}
