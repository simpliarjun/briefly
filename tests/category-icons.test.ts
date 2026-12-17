import { describe, expect, it } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { CategoryIcon } from '../src/components/CategoryIcon'
import type { Category } from '../src/types'

describe('Bespoke CategoryIcon SVGs', () => {
  const expectedColors: Record<Category, string> = {
    Brand: 'peach',
    Industry: 'lilac',
    Competition: 'blue',
    General: 'yellow',
  }

  it('renders 4 completely distinct optical SVGs with consistent stroke attributes and exact container tokens', () => {
    const geometries = new Set<string>()
    const pathDValues = new Set<string>()

    for (const [category, colorClass] of Object.entries(expectedColors) as Array<[Category, string]>) {
      const html = renderToStaticMarkup(createElement(CategoryIcon, { category, size: 'large' }))
      expect(html).toContain(`category-icon ${colorClass} large`)
      expect(html).toContain('<svg')
      expect(html).toContain('viewBox="0 0 24 24"')
      expect(html).toContain('stroke="currentColor"')
      expect(html).toContain('stroke-width="1.75"')
      expect(html).toContain('stroke-linecap="round"')
      expect(html).toContain('stroke-linejoin="round"')
      expect(html).toContain('aria-hidden="true"')

      const svgInner = html.match(/<svg[^>]*>([\s\S]*?)<\/svg>/)?.[1] ?? ''
      expect(svgInner.length).toBeGreaterThan(10)
      geometries.add(svgInner)

      const dMatches = Array.from(svgInner.matchAll(/\bd="([^"]+)"/g)).map((m) => m[1])
      for (const d of dMatches) {
        expect(pathDValues.has(d)).toBe(false)
        pathDValues.add(d)
      }
    }

    expect(geometries.size).toBe(4)
  })
})
