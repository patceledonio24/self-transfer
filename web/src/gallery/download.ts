import { api, type Asset } from '../api'

/** One plain file downloads as it is. Several files, or a Live Photo, download as a ZIP. */
export async function download(assets: Pick<Asset, 'id' | 'liveVideoId'>[]): Promise<void> {
  const [first] = assets
  if (!first) return
  const url =
    assets.length === 1 && !first.liveVideoId
      ? `/api/assets/${first.id}/original?download=1`
      : (await api<{ url: string }>('/api/downloads', { body: { ids: assets.map((a) => a.id) } })).url
  const link = document.createElement('a')
  link.href = url
  link.download = ''
  document.body.append(link)
  link.click()
  link.remove()
}
