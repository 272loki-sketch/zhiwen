import { create } from "zustand";
import { loadProviders, type ProviderRow } from "@/settings/settingsApi";

const PROVIDER_KEY = "jh.chat.provider";

function savedProvider() {
  try {
    return localStorage.getItem(PROVIDER_KEY) ?? "";
  } catch {
    return "";
  }
}

interface ChatProviders {
  providers: ProviderRow[];
  preferred: string;
  load: () => Promise<void>;
  select: (id: string) => void;
}

export const useChatProviders = create<ChatProviders>((set) => ({
  providers: [],
  preferred: savedProvider(),
  load: async () => {
    const providers = await loadProviders().catch(() => []);
    set({ providers });
  },
  select: (preferred) => {
    set({ preferred });
    try {
      localStorage.setItem(PROVIDER_KEY, preferred);
    } catch {
      return;
    }
  },
}));

export function useSelectedProvider(id?: string) {
  return useChatProviders(({ providers, preferred }) =>
    providers.find((provider) => provider.id === id)
    ?? providers.find((provider) => provider.id === preferred)
    ?? providers.find((provider) => provider.is_default)
    ?? providers[0]
  );
}
