const owners = new Map<string, number>();
export const takeoverActive = (userId: string) => (owners.get(userId) ?? 0) > 0;
export const beginTakeover = (userId: string) => owners.set(userId,(owners.get(userId) ?? 0)+1);
export const endTakeover = (userId: string) => {const n=(owners.get(userId) ?? 1)-1;if(n)owners.set(userId,n);else owners.delete(userId);};
