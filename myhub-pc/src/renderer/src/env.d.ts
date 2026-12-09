import type { MyHubApi } from '@shared/ipc'

declare global {
  interface Window {
    myhub: MyHubApi
  }
}

export {}
