import { expect, it } from 'vitest';
import { withoutPlanner } from './tasks';

it('drops the planner link from a copied task, keeping the worktree', () => {
  const task = { title: 'T', branch: 'b', baseBranch: 'm', worktreePath: '/wt', repoPath: '/r', plannerOf: 'o1' };
  expect(withoutPlanner(task)).toEqual({ title: 'T', branch: 'b', baseBranch: 'm', worktreePath: '/wt', repoPath: '/r' });
  expect(withoutPlanner(null)).toBeNull();
});
