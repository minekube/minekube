import type {APIRoute} from 'astro'
import source from '../../../../tools/minekube-cli/install.ps1?raw'
import {installerResponse} from '../installers'

// `powershell -c "irm https://minekube.com/install.ps1 | iex"`: the CLI's installer for Windows.
export const GET: APIRoute = () => installerResponse(source)
