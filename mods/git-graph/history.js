export function grewWhileLoading({ sameView, sameHead, shownCount, requestedCount, freshCount }) {
  return sameView && sameHead && freshCount > 0 && shownCount > requestedCount && shownCount > freshCount;
}
