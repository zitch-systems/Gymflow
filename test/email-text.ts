import { gymBrand } from '@/lib/email/brand';
import { renderEmail, type EmailContent } from '@/lib/email/layout';

/** What somebody reads in an email, without its design. */
export const emailText = (content: EmailContent): string => renderEmail({
  brand: gymBrand({ id: 'gym', name: 'Iron Temple', slug: 'iron-temple' } as Parameters<typeof gymBrand>[0]),
  title: content.subject, preheader: content.preheader, blocks: content.blocks,
}).text;
