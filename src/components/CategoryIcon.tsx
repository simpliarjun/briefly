import type { Category } from '../types'

export const categoryInfo: Record<
  Category,
  { color: 'peach' | 'lilac' | 'blue' | 'yellow'; description: string; suggestions: string[] }
> = {
  Brand: {
    color: 'peach',
    description: 'Your brand in the conversation',
    suggestions: [
      'What are people saying about us?',
      'Recent mentions of our brand',
      'Our latest announcements',
    ],
  },
  Industry: {
    color: 'lilac',
    description: 'The shifts shaping your industry',
    suggestions: [
      'What’s changing in our industry?',
      'Emerging trends to watch',
      'Latest industry news',
    ],
  },
  Competition: {
    color: 'blue',
    description: 'Keep an eye on the competition',
    suggestions: [
      'What are our competitors up to?',
      'Recent product launches',
      'Compare competitor coverage',
    ],
  },
  General: {
    color: 'yellow',
    description: 'A little bit of everything else',
    suggestions: [
      'What happened in the world today?',
      'Stories worth knowing',
      'The week in technology',
    ],
  },
}

function BrandSealSvg({ size }: { size: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M12 3.25 19.25 8.5 16.5 19.75H7.5L4.75 8.5 12 3.25Z" />
      <path d="M8.25 10.75 12 14.5 15.75 10.75" />
      <path d="M12 6.75V8.75" />
    </svg>
  )
}

function IndustryPillarsSvg({ size }: { size: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M4 19.5H20" />
      <path d="M6.25 19.5V12.5H9.25V19.5" />
      <path d="M10.5 19.5V8H13.5V19.5" />
      <path d="M14.75 19.5V10.5H17.75V19.5" />
      <path d="M4.5 7.75C8.5 4.25 15.5 4.25 19.5 7.75" />
    </svg>
  )
}

function CompetitionRadarSvg({ size }: { size: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <circle cx="12" cy="12" r="7.25" />
      <circle cx="12" cy="12" r="2.6" />
      <path d="M12 2.5V5.75" />
      <path d="M12 18.25V21.5" />
      <path d="M2.5 12H5.75" />
      <path d="M18.25 12H21.5" />
    </svg>
  )
}

function GeneralFolioSvg({ size }: { size: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M4.5 5.5H15.5A1.5 1.5 0 0 1 17 7V18.5A1.5 1.5 0 0 1 15.5 20H6A1.5 1.5 0 0 1 4.5 18.5V5.5Z" />
      <path d="M17 9.5H19.5V17.75A1.75 1.75 0 0 1 17.75 19.5H15.5" />
      <path d="M7.5 9H13.75V12H7.5V9Z" />
      <path d="M7.5 15H13.75" />
      <path d="M7.5 17.5H11.5" />
    </svg>
  )
}

export function CategoryIcon({
  category,
  size = '',
}: {
  category: Category
  size?: '' | 'large'
}) {
  const px = size === 'large' ? 23 : 18
  return (
    <span className={`category-icon ${categoryInfo[category].color} ${size}`}>
      {category === 'Brand' && <BrandSealSvg size={px} />}
      {category === 'Industry' && <IndustryPillarsSvg size={px} />}
      {category === 'Competition' && <CompetitionRadarSvg size={px} />}
      {category === 'General' && <GeneralFolioSvg size={px} />}
    </span>
  )
}
