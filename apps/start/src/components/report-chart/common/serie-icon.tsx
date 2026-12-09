import type { LucideIcon, LucideProps } from 'lucide-react';
import {
  ActivityIcon,
  ExternalLinkIcon,
  HelpCircleIcon,
  MailIcon,
  MessageCircleIcon,
  MonitorIcon,
  MonitorPlayIcon,
  PodcastIcon,
  ScanIcon,
  SearchIcon,
  SmartphoneIcon,
  TabletIcon,
  TvIcon,
} from 'lucide-react';
import { useMemo } from 'react';

import { NOT_SET_VALUE } from '@openpanel/constants';

import { useAppContext } from '@/hooks/use-app-context';
import { cn } from '@/utils/cn';
import flags from './serie-icon.flags';
import logos from './serie-icon.logos';
import iconsWithUrls from './serie-icon.urls';

type SerieIconProps = Omit<LucideProps, 'name'> & {
  name?: string | string[];
};

function getProxyImage(url: string) {
  return `/misc/favicon?url=${encodeURIComponent(url)}`;
}

// `direct`: a fixed logo URL the browser loads itself; otherwise a path on
// the api (the favicon lookup).
const createImageIcon = (url: string, direct = false) => {
  return ((_props: LucideProps) => {
    const context = useAppContext();
    return (
      <img
        alt="serie icon"
        // A logo may be an SVG with a percentage width, which renders at 0px
        // unless the box is fixed.
        className={cn(
          'max-h-4 rounded-[2px] object-contain',
          direct && 'size-4',
        )}
        src={direct ? url : context.apiUrl?.replace(/\/$/, '') + url}
        referrerPolicy={direct ? 'no-referrer' : undefined}
        loading="lazy"
        decoding="async"
      />
    );
  }) as LucideIcon;
};

const mapper: Record<string, LucideIcon> = {
  // Events
  screen_view: MonitorPlayIcon,
  session_start: ActivityIcon,
  session_end: ActivityIcon,
  link_out: ExternalLinkIcon,

  // Misc
  smarttv: TvIcon,
  mobile: SmartphoneIcon,
  desktop: MonitorIcon,
  tablet: TabletIcon,
  search: SearchIcon,
  social: PodcastIcon,
  email: MailIcon,
  podcast: PodcastIcon,
  comment: MessageCircleIcon,
  unknown: HelpCircleIcon,
  [NOT_SET_VALUE]: ScanIcon,

  ...Object.entries(iconsWithUrls).reduce(
    (acc, [key, value]) => ({
      ...acc,
      [key]: createImageIcon(getProxyImage(value)),
    }),
    {},
  ),

  ...Object.entries(logos).reduce(
    (acc, [key, value]) => ({
      ...acc,
      [key]: createImageIcon(value, true),
    }),
    {},
  ),

  ...flags,
};

export function SerieIcon({ name: names, ...props }: SerieIconProps) {
  const name = Array.isArray(names) ? names[0] : names;
  const Icon = useMemo(() => {
    if (!name) {
      return null;
    }

    const mapped = mapper[name.toLowerCase()] ?? null;

    if (mapped) {
      return mapped;
    }

    if (name.includes('http')) {
      return createImageIcon(getProxyImage(name));
    }

    // Matching image file name
    if (name.match(/(.+)\.\w{2,3}$/)) {
      return createImageIcon(getProxyImage(`https://${name}`));
    }

    return null;
  }, [name]);

  return Icon ? (
    <div className="relative max-h-4 flex-shrink-0 [&_svg]:!rounded-[2px]">
      <Icon size={16} {...props} name={name} />
    </div>
  ) : null;
}
