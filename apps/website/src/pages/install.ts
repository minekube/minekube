import type {APIRoute} from 'astro'
import source from '../../../../tools/minekube-cli/install.sh?raw'
import {installerResponse} from '../installers'

// `curl -fsSL https://minekube.com/install | bash`: the CLI's installer for macOS and Linux.
export const GET: APIRoute = () => installerResponse(source)
