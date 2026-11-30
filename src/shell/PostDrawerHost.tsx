import { AnimatePresence } from 'motion/react';
import { useQueryState, useRouter } from '../app/router/router';
import { ContentDrawer } from '../pages/content/ContentBoardPage';

/** Tells open pages that a post changed, so lists and calendars reload what they show. */
export const announceContentChanged = () => window.dispatchEvent(new Event('mobde3:content-changed'));

/**
 * Opens a workspace post over the current page. On Comments, older `?post=` links select a social post
 * whose key the Comments page resolves in its own list.
 */
export function PostDrawerHost() {
  const [query, setQuery] = useQueryState();
  const { path } = useRouter();
  const id = path === '/comments' ? null : query.get('post');
  return (
    <AnimatePresence>
      {id && <ContentDrawer key={id} id={id} onClose={() => setQuery({ post: null, publish: null })} onChanged={announceContentChanged} />}
    </AnimatePresence>
  );
}
