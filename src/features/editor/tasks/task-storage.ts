import { LOCAL_STORAGE_KEYS } from "../../../utils/constants";
import { createStorage, type DateFilter, defaultStorageProvider, type StorageProvider } from "../../../utils/storage";
import { notifyLocalSyncChange } from "../../sync/events";

export type TaskStorage = {
  getAll: () => CompletedTask[];
  getById: (id: string) => CompletedTask | null;
  save: (task: CompletedTask) => void;
  deleteById: (id: string) => void;
  deleteByIdentifier: (taskIdentifier: string) => void;
  deleteAll: () => void;
  getByDate: (filter?: DateFilter) => Record<string, CompletedTask[]>;
};
/**
 * Generate a unique identifier for a task based on its content
 */
export const generateTaskIdentifier = (taskContent: string): string => {
  let hash = 0;
  for (let i = 0; i < taskContent.length; i++) {
    const char = taskContent.charCodeAt(i);
    hash = (hash << 5) - hash + char;
    hash = hash & hash; // Convert to 32bit integer
  }
  return `task-${Math.abs(hash)}`;
};

// Task Storage factory function
const createTaskStorage = (storage: StorageProvider): TaskStorage => {
  const baseStorage = createStorage<CompletedTask>(storage, LOCAL_STORAGE_KEYS.COMPLETED_TASKS);

  const save = (task: CompletedTask): void => {
    baseStorage.save(task);
    notifyLocalSyncChange({
      entityType: "completed_task",
      entityId: task.id,
      action: "upsert",
      payload: task as unknown as Record<string, unknown>,
    });
  };

  const deleteById = (id: string): void => {
    baseStorage.deleteById(id);
    notifyLocalSyncChange({
      entityType: "completed_task",
      entityId: id,
      action: "delete",
      payload: { id },
    });
  };

  const deleteAll = (): void => {
    const existing = baseStorage.getAll();
    baseStorage.deleteAll();
    for (const item of existing) {
      notifyLocalSyncChange({
        entityType: "completed_task",
        entityId: item.id,
        action: "delete",
        payload: { id: item.id },
      });
    }
  };

  const deleteByIdentifier = (taskIdentifier: string): void => {
    try {
      const tasks = baseStorage.getAll();
      const removed = tasks.filter((task) => task.taskIdentifier === taskIdentifier);
      const updatedTasks = tasks.filter((task) => task.taskIdentifier !== taskIdentifier);
      storage.setItem(LOCAL_STORAGE_KEYS.COMPLETED_TASKS, JSON.stringify(updatedTasks));
      for (const item of removed) {
        notifyLocalSyncChange({
          entityType: "completed_task",
          entityId: item.id,
          action: "delete",
          payload: { id: item.id },
        });
      }
    } catch (error) {
      console.error("Error deleting task by identifier:", error);
    }
  };

  return {
    ...baseStorage,
    save,
    deleteById,
    deleteAll,
    deleteByIdentifier,
  };
};

export const taskStorage = createTaskStorage(defaultStorageProvider);

export type CompletedTask = {
  id: string;
  content: string;
  completedAt: string; // ISO string
  originalLine: string;
  taskIdentifier: string; // Unique identifier for the task
  section: string | undefined; // Section name the task belongs to
};
