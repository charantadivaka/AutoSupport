import {
  Controller,
  Post,
  Get,
  Delete,
  Param,
  Body,
  Query,
  UseInterceptors,
  UploadedFile,
  UseGuards,
  ParseUUIDPipe,
  HttpCode,
  HttpStatus,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { FileInterceptor } from '@nestjs/platform-express';
import {
  ApiTags,
  ApiOperation,
  ApiResponse,
  ApiBearerAuth,
  ApiCookieAuth,
  ApiConsumes,
  ApiBody,
} from '@nestjs/swagger';
import { Role } from '@prisma/client';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { UserPayloadDto } from '../auth/dto/auth-response.dto';
import { KnowledgeService } from './knowledge.service';
import { MAX_UPLOAD_BYTES, multerFileFilter } from './services/file-upload.validator';
import { SearchKnowledgeDto } from './dto/search-knowledge.dto';
import { UploadDocumentDto } from './dto/upload-document.dto';
import { PaginationQueryDto } from '../common/dto/pagination-query.dto';

@ApiTags('Knowledge')
@UseGuards(JwtAuthGuard, RolesGuard)
@ApiBearerAuth()
@ApiCookieAuth()
@Controller('knowledge')
export class KnowledgeController {
  constructor(private readonly knowledgeService: KnowledgeService) {}

  @Post('documents')
  @HttpCode(HttpStatus.ACCEPTED)
  @Roles(Role.ADMIN)
  @Throttle({ default: { limit: 10, ttl: 60000 } })
  @ApiOperation({ summary: 'Upload and enqueue PDF or plain-text document for async pgvector ingestion (Admin only)' })
  @ApiResponse({ status: 202, description: 'Document accepted and queued for background processing' })
  @ApiConsumes('multipart/form-data')
  @ApiBody({
    schema: {
      type: 'object',
      properties: {
        file: { type: 'string', format: 'binary' },
        title: { type: 'string', example: 'Standard Return & Warranty Policy 2026' },
      },
    },
  })
  @UseInterceptors(
    FileInterceptor('file', {
      limits: { fileSize: MAX_UPLOAD_BYTES, files: 1 },
      fileFilter: multerFileFilter,
    }),
  )
  uploadDocument(
    @UploadedFile() file: Express.Multer.File,
    @Body() dto: UploadDocumentDto,
    @CurrentUser() user: UserPayloadDto,
  ) {
    return this.knowledgeService.uploadDocument(file, dto.title || '', user.id);
  }

  @Get('documents')
  @Roles(Role.ADMIN, Role.AGENT)
  @ApiOperation({ summary: 'List paginated knowledge base documents and processing statuses' })
  @ApiResponse({ status: 200, description: 'Paginated list of knowledge documents' })
  findAll(@Query() query: PaginationQueryDto) {
    return this.knowledgeService.findAllDocuments(query);
  }

  @Get('documents/:id')
  @Roles(Role.ADMIN, Role.AGENT)
  @ApiOperation({ summary: 'Get document details with all indexed chunks' })
  @ApiResponse({ status: 200, description: 'Document and chunk details' })
  findOne(@Param('id', ParseUUIDPipe) id: string) {
    return this.knowledgeService.findOneDocument(id);
  }

  @Delete('documents/:id')
  @Roles(Role.ADMIN)
  @ApiOperation({ summary: 'Delete document and cascade-remove all vector chunks (Admin only)' })
  @ApiResponse({ status: 200, description: 'Document deleted' })
  deleteDocument(@Param('id', ParseUUIDPipe) id: string) {
    return this.knowledgeService.deleteDocument(id);
  }

  @Post('search')
  @Roles(Role.ADMIN, Role.AGENT)
  @Throttle({ ai: { limit: 10, ttl: 60000 } })
  @ApiOperation({ summary: 'Execute pgvector semantic search query to test RAG retrieval (Admin/Agent)' })
  @ApiResponse({ status: 200, description: 'Retrieved chunks with similarity scores' })
  async search(@Body() body: SearchKnowledgeDto) {
    return this.knowledgeService.searchSimilarChunks(
      body.query.trim(),
      body.limit ?? 4,
      body.threshold ?? 0.5,
    );
  }
}
