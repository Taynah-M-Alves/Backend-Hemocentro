import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseIntPipe,
  Patch,
  Post,
  Query,
} from '@nestjs/common';
import { lerCriarColaboradorDto } from '../dtos/colaborador.dto.js';
import { lerFiltroAtivo } from '../utils/validacao.js';
import { UsuarioId } from '../decorators/usuario-id.decorator.js';
import { ColaboradorService } from '../services/colaborador.service.js';

@Controller('colaboradores')
export class ColaboradoresController {
  constructor(private readonly colaboradores: ColaboradorService) {}

  /** GET /api/colaboradores?busca=mar&ativo=true — ativo=true só ativos (select das fichas), false só inativos, sem ele todos. */
  @Get()
  buscar(@Query('busca') busca?: string, @Query('ativo') ativo?: string) {
    return this.colaboradores.buscar(busca, lerFiltroAtivo(ativo));
  }

  /** GET /api/colaboradores/gerenciamento — ativos e inativos. */
  @Get('gerenciamento')
  listarGerenciamento() {
    return this.colaboradores.listarGerenciamento();
  }

  /** POST /api/colaboradores — { nome }. */
  @Post()
  criar(@Body() body: unknown, @UsuarioId() autorId: number) {
    return this.colaboradores.criar(lerCriarColaboradorDto(body), autorId);
  }

  /** PATCH /api/colaboradores/:id — { nome }. */
  @Patch(':id')
  alterar(@Param('id', ParseIntPipe) id: number, @Body() body: unknown, @UsuarioId() autorId: number) {
    return this.colaboradores.alterar(id, lerCriarColaboradorDto(body), autorId);
  }

  @Post(':id/inativar')
  @HttpCode(HttpStatus.OK)
  inativar(@Param('id', ParseIntPipe) id: number, @UsuarioId() autorId: number) {
    return this.colaboradores.definirAtivo(id, false, autorId);
  }

  @Post(':id/reativar')
  @HttpCode(HttpStatus.OK)
  reativar(@Param('id', ParseIntPipe) id: number, @UsuarioId() autorId: number) {
    return this.colaboradores.definirAtivo(id, true, autorId);
  }
}
