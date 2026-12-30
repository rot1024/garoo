import type { Post } from "./types";

// Mirrors garoo/model.go: the special "text" category.
export const TEXT_CATEGORY = "_";

export function isText(post: Post): boolean {
  return post.category === TEXT_CATEGORY;
}

export function isSpecialCategory(post: Post): boolean {
  return isSpecialCategoryName(post.category ?? "");
}

export function isSpecialCategoryName(c: string): boolean {
  return c === "" || c === "-" || c === TEXT_CATEGORY;
}
